import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { Resvg } from "@resvg/resvg-js";
import { parseChemFence, sanitizeInlineSvg } from "../core/visual-blocks.ts";
import { plotSpec, renderPlotSvg, type PlotSpec } from "./plot.ts";

import type { ScienceSearchPlan } from "./science-figure-ranking.ts";

export type FigureLocale = "zh-CN" | "en";
export interface ScienceFallback {
	caption: string;
	imagePrompt?: string;
	plot?: PlotSpec;
	chem?: string;
	panels?: { title: string; labels: string[] }[];
	link?: string;
}
export type FigureFallbackAsset = { bytes: Buffer; caption: string; sourceLabel: string };

const fenced = (text: string, name: string) => text.match(new RegExp("^\x60{3}" + name + "\\s*\\r?\\n([\\s\\S]*?)^\\x60{3}", "m"))?.[1];

const canvasFont = ["Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "WenQuanYi Zen Hei"]
	.find((name) => GlobalFonts.has(name)) ?? "sans-serif";

function givenNumber(text: string, expression: RegExp): number | undefined {
	const value = text.match(expression)?.[1];
	return value === undefined ? undefined : Number(value);
}

function knownPlot(text: string, zh: boolean, unanswered: boolean): unknown {
	const inline = fenced(text, "plot");
	if (inline) return JSON.parse(inline);
	if (/\bEyring\b/i.test(text) && /半衰期|half.life/i.test(text)) {
		const celsius = givenNumber(text, /(-?\d+(?:\.\d+)?)\s*(?:\\\s*)?(?:(?:\^\s*)?\\circ\\text\{C\}|°\s*C)/);
		if (celsius === undefined || celsius <= -273.15) return;
		const t = celsius + 273.15;
		const transmission = givenNumber(text, /(?:\\kappa|κ)\s*=\s*(\d+(?:\.\d+)?)/) ?? 1;
		if (transmission <= 0) return;
		const kilojoules = !/kcal/i.test(text) && /kJ/.test(text);
		const unit = kilojoules ? "kJ/mol" : "kcal/mol";
		const scale = kilojoules ? 4.184 : 1;
		return {
			x: { label: (zh ? "活化自由能 ΔG‡" : "Activation free energy ΔG‡") + " (" + unit + ")", min: 20 * scale, max: 32 * scale },
			y: { label: zh ? "半衰期 (h)" : "Half-life (h)", log: true },
			series: [{ label: "Eyring · " + celsius + " °C", expr: "A * exp(B * x)", params: {
				A: Math.LN2 * 6.62607015e-34 / (transmission * 1.380649e-23 * t * 3600), B: (kilojoules ? 1000 : 4184) / (8.31446261815324 * t),
			} }],
		};
	}
	if (/一级反应|first.order reaction/i.test(text) && /半衰期|half.life/i.test(text)) {
		return {
			x: { label: zh ? "时间 / 初始半衰期" : "Time / initial half-life", min: 0, max: 3 },
			y: { label: zh ? "相对初始浓度 c/c₀" : "Normalized concentration c/c₀" },
			series: [{ label: zh ? "一级反应" : "First-order reaction", expr: "exp(-0.6931471805599453*x)" }],
			marks: [{ x: 1, label: zh ? "基准半衰期" : "Baseline half-life" }],
		};
	}
	if (/\bMMA\b|甲基丙烯酸甲酯|methyl methacrylate/i.test(text) && /体积|shrinkage/i.test(text)) {
		const loss = givenNumber(text, /(?:减少|缩小|decreas\w* by)\s*\$?(\d+(?:\.\d+)?)/i);
		if (loss === undefined) return;
		return {
			x: { label: zh ? "双键消耗量 (mol)" : "Double bonds consumed (mol)", min: 0, max: 1.5 },
			y: { label: zh ? "体积减少量 (cm³)" : "Volume decrease (cm³)" },
			series: [{ label: zh ? "题给单位双键收缩量" : "Given volume change per double bond", expr: "v*x", params: { v: loss } }],
			...(!unanswered ? { marks: [{ x: 1, label: loss + " cm³/mol" }] } : {}),
		};
	}
	if (/振子强度|oscillator strength/i.test(text) && /跃迁|transition/i.test(text)) {
		return {
			x: { label: zh ? "归一化频率偏移" : "Normalized frequency offset", min: -4, max: 4 },
			y: { label: zh ? "吸收截面（任意单位）" : "Absorption cross section (arb. units)" },
			series: [
				{ label: zh ? "较窄的谱线" : "Narrow band", expr: "exp(-x*x/0.72)/0.6" },
				{ label: zh ? "较宽的谱线" : "Broad band", expr: "exp(-x*x/2.88)/1.2" },
			],
		};
	}
}

export function knownScienceFallback(text: string, locale: FigureLocale, unanswered: boolean): ScienceFallback | undefined {
	const zh = locale === "zh-CN";
	const plot = plotSpec.safeParse(knownPlot(text, zh, unanswered));
	if (plot.success) {
		const caption = /振子强度|oscillator strength/i.test(text)
			? (zh ? "示意谱线用于比较谱线宽度与整条谱带的吸收。" : "Illustrative bands for comparing width and absorption across the entire band.")
			: (zh ? "按题目所给关系绘制的定量曲线。" : "A numerical plot of the relationship in the question.");
		return { plot: plot.data, caption };
	}
	const chem = fenced(text, "chem");
	if (chem) return { chem, caption: zh ? "题目中的分子或反应结构。" : "Molecular or reaction structure from the question." };
	if (/二芳基甲基正离子|diarylmethyl cation|benzhydryl cation/i.test(text) && /二芳基甲烷|diarylmethane|diphenylmethane/i.test(text)) {
		return {
			chem: "c1ccccc1Cc2ccccc2 | " + (zh ? "二苯基甲烷" : "Diphenylmethane") +
				"\n[CH+](c1ccccc1)c2ccccc2 | " + (zh ? "二苯基甲基正离子" : "Diphenylmethyl cation"),
			caption: zh ? "以两个苯环为例，对照中性二芳基甲烷与二芳基甲基正离子的中心碳。" :
				"Phenyl rings illustrate the central carbon of a neutral diarylmethane and its carbocation.",
		};
	}
}

export function lessonSearchTerms(text: string): ScienceSearchPlan | undefined {
	const make = (
		coreEntity: string, chineseQuery: string, mechanismOrContext: string,
		queries: string[], synonyms: string[] = [],
		queryType: ScienceSearchPlan["queryType"] = "mechanism",
	) => ({ coreEntity, chineseQuery, mechanismOrContext, queries, synonyms: [chineseQuery, ...synonyms], queryType });
	if (/\bPGMEA\b/i.test(text)) {
		return make("PGMEA", "丙二醇甲醚醋酸酯", "xylene solvent water activity hydrogen bonding",
			["PGMEA water activity", "propylene glycol methyl ether acetate"], ["propylene glycol monomethyl ether acetate", "propylene glycol methyl ether acetate", "1-methoxy-2-propyl acetate"]);
	}
	if (/二芳基甲基正离子|diarylmethyl cation|benzhydryl cation/i.test(text)) {
		return make("diarylmethyl cation", "二芳基甲基正离子", "visible absorption conjugation vacant p orbital",
			["diarylmethyl cation UV Vis absorption", "diphenylmethyl cation"], ["benzhydryl cation", "diphenylmethyl cation", "diarylmethyl carbocation"]);
	}
	if (/\bEyring\b/i.test(text) && /半衰期|half.life/i.test(text)) {
		return make("Eyring equation", "艾林方程", "activation free energy first-order half-life",
			["Eyring equation half-life", "transition state theory"], ["Eyring Polanyi equation", "transition state theory"], "data");
	}
	if (/一级反应|first.order reaction/i.test(text) && /半衰期|half.life/i.test(text)) {
		return make("first-order reaction", "一级反应", "half-life exponential concentration decay",
			["first-order reaction", "first-order reaction half-life"], ["first order kinetics", "first-order kinetics"], "data");
	}
	if (/\bMMA\b|甲基丙烯酸甲酯|methyl methacrylate/i.test(text) && /体积|shrinkage/i.test(text)) {
		return make("methyl methacrylate", "甲基丙烯酸甲酯", "volumetric polymerization shrinkage double bond consumption",
			["methyl methacrylate", "polymerization shrinkage"], ["MMA", "poly(methyl methacrylate)", "PMMA"], "data");
	}
	if (/振子强度|oscillator strength/i.test(text)) {
		return make("oscillator strength", "振子强度", "integrated absorption cross section spectrum transition",
			["oscillator strength", "integrated absorption cross section"], ["absorption oscillator strength"], "data");
	}
	if (/隐式溶剂|implicit solvation/i.test(text)) {
		return make("implicit solvation", "隐式溶剂模型", "continuum dielectric solvent compared to explicit molecules",
			["implicit solvation", "continuum solvation model"], ["implicit solvent", "continuum solvation", "implicit solvation methods"]);
	}
	if (!/银行|bank/i.test(text)) return;
	if (/工资|payroll/i.test(text)) return make("payroll", "银行工资入账", "bank payroll paid into own employee deposit account",
		["bank payroll journal entry", "payroll journal entry"], ["staff wages", "employee wages"]);
	if (/坏账|收不回|write.off/i.test(text)) return make("loan write-off", "贷款核销", "bank loan write-off T-account deposit unchanged",
		["loan write off balance sheet", "non-performing loan write-off"], ["write off", "loan loss", "bad debt"]);
	if (/还清|还款|本金|repay/i.test(text)) return make("loan repayment", "银行贷款还款", "repayment from same bank deposit principal interest T-account",
		["bank loan repayment", "repaying bank debt"], ["loan repaid", "repayment of loan", "debt repayment"]);
	if (/跨行|interbank/i.test(text)) return make("interbank payment", "跨行清算", "payer and receiver bank reserves and deposits",
		["interbank payment settlement", "bank reserve settlement"], ["interbank settlement", "clearing and settlement"]);
	if (/一一配对|四种银行业务|match/i.test(text)) return make("bank balance sheet", "银行资产负债表", "journal entries for transaction classes",
		["bank accounting T-accounts", "bank balance sheet"], ["bank balance sheets"]);
	if (/贷款|deposit|loan|存款/i.test(text)) return make("money creation", "存款创造", "loan origination creates deposits same bank T accounts",
		["money creation bank lending", "bank lending creates deposits"], ["bank lending", "deposit creation", "money creation"]);
}
export function groundedScienceSchematic(text: string, locale: FigureLocale): ScienceFallback | undefined {
	const zh = locale === "zh-CN";
	const panel = (title: string, ...labels: string[]) => ({ title, labels });
	if (/银行|bank/i.test(text) && /存款|账本|账户|贷款|准备金|deposit|loan|payroll|reserves/i.test(text)) {
		const before = zh ? "业务前" : "Before";
		const after = zh ? "业务后" : "After";
		const accounting = zh ? "每一步都满足 资产 = 负债 + 权益" : "Assets = liabilities + equity at each step";
		let operation: string;
		let affected: string[];
		if (/工资|payroll/i.test(text)) {
			operation = zh ? "本行代发工资" : "Pay own employees";
			affected = zh ? ["员工在本行的账户", "工资费用"] : ["Employee account", "Wage expense"];
		} else if (/坏账|收不回|write.off/i.test(text)) {
			operation = zh ? "核销坏账" : "Write off the loan";
			affected = zh ? ["贷款账面余额", "原存款账户", "银行权益"] : ["Loan balance", "Existing deposit", "Bank equity"];
		} else if (/还清|还款|本金|repay/i.test(text)) {
			operation = zh ? "用存款偿还贷款" : "Repay from a deposit";
			affected = zh ? ["贷款余额", "借款人的存款", /利息|interest/i.test(text) ? "利息与银行权益" : "资产与负债同时核对"] :
				["Loan balance", "Borrower’s deposit", /利息|interest/i.test(text) ? "Interest and equity" : "Check both balance-sheet sides"];
		} else if (/跨行|interbank/i.test(text)) {
			operation = zh ? "跨行付款与清算" : "Interbank payment";
			affected = zh ? ["付款人在甲行的存款", "两家银行的准备金", "卖家在乙行的存款"] :
				["Payer’s deposit at bank A", "Reserves at each bank", "Seller’s deposit at bank B"];
		} else if (/一一配对|四种银行业务|match/i.test(text)) {
			operation = zh ? "逐笔核对业务" : "Classify each transaction";
			affected = zh ? ["现金与贷款", "存款余额", "权益"] : ["Cash and loans", "Deposits", "Equity"];
		} else {
			operation = zh ? "贷款记入同一银行的账户" : "Credit the loan at the same bank";
			affected = zh ? ["银行持有的贷款合同", "借款人的账户余额", "银行的库存现金"] :
				["Loan contract held by bank", "Borrower’s balance", "Cash held by bank"];
		}
		return {
			caption: operation + (zh ? "时应追踪的账目。" : " and the accounts to trace."),
			link: accounting,
			panels: [panel(before, ...(zh ? ["资产", "负债", "权益"] : ["Assets", "Liabilities", "Equity"])),
				panel(operation, ...affected),
				panel(after, ...(zh ? ["资产变化 ΔA", "负债变化 ΔL", "权益变化 ΔE"] : ["Change in assets", "Change in liabilities", "Change in equity"]))],
		};
	}
	if (/\bPGMEA\b/i.test(text) && /二甲苯|xylene/i.test(text) && /水活度|water activity/i.test(text)) {
		return {
			caption: zh ? "同温、等含水量下，两种溶剂提供的局部相互作用不同。" : "Two solvent environments at the same temperature and trace water content.",
			link: zh ? "比较水分子周围的相互作用，再判断其逸出倾向。" : "Compare the interactions around each water molecule.",
			panels: [panel(zh ? "二甲苯 + 痕量水" : "Xylene + trace water", "H–O–H", zh ? "溶剂无醚氧或羰基氧" : "No ether or carbonyl oxygen"),
				panel(zh ? "二甲苯 / PGMEA + 痕量水" : "Xylene / PGMEA + trace water", "O=C–O  ···  H–O–H",
					zh ? "PGMEA 氧位点可接受氢键" : "PGMEA oxygen can accept a hydrogen bond")],
		};
	}
	if (/隐式溶剂|implicit solvation/i.test(text)) {
		return {
			caption: zh ? "保留的溶剂信息随表示方法而改变。" : "The solvent representation determines what information is preserved.",
			link: zh ? "比较单个分子坐标与连续介质响应。" : "Compare molecular coordinates with continuous dielectric response.",
			panels: [panel(zh ? "显式溶剂" : "Explicit solvent", "H₂O  ···  solute  ···  H₂O", zh ? "有单个分子及其位置" : "Individual molecules and positions"),
				panel(zh ? "隐式溶剂" : "Implicit solvent", "ε(r)  ···  solute  ···  ε(r)", zh ? "溶剂由连续介质表示" : "Solvent represented by a continuum")],
		};
	}
}
export function inlineScienceDiagram(text: string): string | undefined {
	const svg = fenced(text, "svg");
	return svg ? sanitizeInlineSvg(svg) ?? undefined : undefined;
}

function svgPng(svg: string): Buffer {
	return Buffer.from(new Resvg(svg, {
		fitTo: { mode: "width", value: 960 },
		font: { defaultFontFamily: canvasFont, sansSerifFamily: canvasFont },
	}).render().asPng());
}

export async function renderQuestionDiagram(svg: string, locale: FigureLocale): Promise<FigureFallbackAsset> {
	const portableSvg = svg.replace(/font-family=(["'])(.*?)\1/gi, 'font-family="' + canvasFont + '"');
	return { bytes: svgPng(portableSvg), sourceLabel: locale === "zh-CN" ? "题目原图" : "Question diagram",
		caption: locale === "zh-CN" ? "题目给出的情境示意。" : "The setup shown in the question." };
}

export function renderScienceSchematic(plan: ScienceFallback, locale: FigureLocale, generated = true): FigureFallbackAsset | undefined {
	const panels = plan.panels?.filter(({ title, labels }) => title && labels.length).slice(0, 3);
	if (!panels?.length) return;
	const canvas = createCanvas(960, 420);
	const ctx = canvas.getContext("2d");
	const zh = locale === "zh-CN";
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = "#202b2b";
	ctx.font = 'bold 30px "' + canvasFont + '"';
	ctx.textAlign = "center";
	ctx.fillText(zh ? "机制示意" : "Mechanism sketch", 480, 54, 850);
	const width = (880 - (panels.length - 1) * 68) / panels.length;
	panels.forEach(({ title, labels }, i) => {
		const x = 40 + (width + 68) * i;
		ctx.fillStyle = i % 2 ? "#e9f3f1" : "#f1edf8";
		ctx.fillRect(x, 95, width, 238);
		ctx.fillStyle = "#202b2b";
		ctx.font = 'bold 25px "' + canvasFont + '"';
		ctx.fillText(title, x + width / 2, 145, width - 24);
		ctx.font = '22px "' + canvasFont + '"';
		labels.slice(0, 3).forEach((label, j) => ctx.fillText(label, x + width / 2, 200 + 43 * j, width - 24));
		if (i < panels.length - 1) {
			ctx.fillStyle = "#315f58";
			ctx.font = 'bold 36px "' + canvasFont + '"';
			ctx.fillText("→", x + width + 34, 220);
		}
	});
	if (plan.link) {
		ctx.fillStyle = "#385452";
		ctx.font = '23px "' + canvasFont + '"';
		ctx.fillText(plan.link, 480, 383, 880);
	}
	return { bytes: canvas.toBuffer("image/png"), caption: plan.caption, sourceLabel: generated ? (zh ? "AI 示意" : "AI schematic") : (zh ? "程序示意" : "Programmatic schematic") };
}

export function renderQuestionSetup(text: string, locale: FigureLocale): FigureFallbackAsset | undefined {
	const zh = locale === "zh-CN";
	const [setup, ...details] = text.split(/(?<=[。？！？!?])\s*|\n{2,}/).map((entry) => entry.trim()).filter(Boolean);
	if (!setup) return;
	return renderScienceSchematic({
		caption: zh ? "题目条件与观察要点。" : "Question setup and points to examine.",
		panels: [
			{ title: zh ? "已知条件" : "Given setup", labels: [setup.slice(0, 88)] },
			{ title: zh ? "观察要点" : "What to examine", labels: [details.at(-1)?.slice(0, 88) ?? (zh ? "找出影响结果的量与关系" : "Identify the quantity and its relationship")] },
		],
	}, locale, false);
}

export async function renderScienceFallback(
	plan: ScienceFallback,
	locale: FigureLocale,
): Promise<FigureFallbackAsset | undefined> {
	const zh = locale === "zh-CN";
	if (plan.plot) {
		const spec = plotSpec.parse(plan.plot);
		return { bytes: svgPng(renderPlotSvg(spec)), caption: plan.caption, sourceLabel: zh ? "程序绘图" : "Computed plot" };
	}
	if (!plan.chem) return;
	const course = parseChemFence(plan.chem);
	const species = [...course.reactants, ...course.products].slice(0, 4);
	if (!species.length) return;
	const { Molecule } = await import("openchemlib");
	const images = await Promise.all(species.map(({ smiles }) =>
		loadImage(svgPng(Molecule.fromSmiles(smiles).toSVG(420, 270)))));
	const canvas = createCanvas(960, 370);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	const width = 940 / images.length;
	images.forEach((image, i) => {
		const scale = Math.min((width - 75) / image.width, 256 / image.height);
		const center = 10 + (i + 0.5) * width;
		ctx.drawImage(image, center - image.width * scale / 2, 14, image.width * scale, image.height * scale);
		ctx.fillStyle = "#29261f";
		ctx.font = 'bold 25px "' + canvasFont + '"';
		ctx.textAlign = "center";
		if (species[i]?.label) ctx.fillText(species[i]!.label!, center, 316, width - 55);
		if (i < images.length - 1) {
			const boundary = (i + 1) * width + 10;
			const arrow = course.kind === "reaction" ? (i + 1 === course.reactants.length ? "→" : "+") : "·";
			ctx.fillText(arrow, boundary, 145);
		}
	});
	return { bytes: canvas.toBuffer("image/png"), caption: plan.caption, sourceLabel: zh ? "化学结构绘图" : "Rendered chemical structure" };
}
