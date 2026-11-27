import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverModels, buildOpenAiCompatibleProvider } from "../src/server/custom-provider.ts";
import { getSupportedThinkingLevels, sdkThinkingRequest, ULTRA } from "../src/core/thinking-levels.ts";
import { modelServicesSchema } from "../src/core/model-services.ts";
import { getSupportedThinkingLevels as sdkLevels } from "@earendil-works/pi-ai";

test("discovery preserves names and advertised efforts, including ultra", async () => {
 const original = globalThis.fetch;
 globalThis.fetch = async () => Response.json({data:[
  {id:"codex/gpt-6.1-sol",display_name:"GPT-6.1-Sol",reasoning:true,reasoning_levels:["low","medium","high","xhigh","max"]},
  {id:"group/smart-split",reasoning:true,supported_reasoning_levels:[{effort:"low"},{effort:"medium"},{effort:"max"},{effort:"ultra"}]}
 ]});
 try {
  const result = await discoverModels("http://127.0.0.1:3425/v1");
  assert.ok(result.ok);
  const sol = result.models.find(m => m.id.includes("6.1"))!;
  assert.equal(sol.name,"GPT-6.1-Sol");
  assert.deepEqual(sol.levels,["low","medium","high","xhigh","max"]);
  const provider = buildOpenAiCompatibleProvider({baseUrl:"http://127.0.0.1:3425/v1",models:result.models});
  const models = provider.getModels();
  assert.ok(Array.isArray(models));
  const smart = models.find(m => m.id === "group/smart-split")!;
  assert.deepEqual(getSupportedThinkingLevels(smart),["low","medium","max","ultra"]);
  const wire = sdkThinkingRequest(smart, ULTRA);
  assert.ok(sdkLevels(wire.model).includes(wire.level));
  assert.equal(wire.model.thinkingLevelMap?.[wire.level],"ultra");
  assert.equal(smart.thinkingLevelMap?.max,"max", "request mapping must not mutate catalog");
  assert.equal(modelServicesSchema.parse({defaults:{visual:{provider:"custom",id:smart.id,thinkingLevel:"ultra"}}}).defaults.visual?.thinkingLevel,"ultra");
 } finally {globalThis.fetch=original;}
});
