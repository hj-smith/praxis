import fs from 'node:fs';
import ts from 'typescript';

const allowed = new Set(['PDF', 'LearnHarness', 'ChatGPT', 'Claude Code', 'English', '简体中文', 'Magpie (codex/gpt-image-2)', 'ai-studio (gemini-3.1-flash-image)']);
const textAttributes = new Set(['placeholder', 'title', 'aria-label', 'alt']);
const issues = [];
let files = 0;

function visitFolder(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      visitFolder(file);
    } else if (file.endsWith('.tsx')) {
      files++;
      checkFile(file);
    }
  }
}

function checkFile(file) {
  const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    let text = '';
    if (ts.isJsxText(node)) {
      // Code elements show literal commands and filenames that must be copyable.
      if (ts.isJsxElement(node.parent) && node.parent.openingElement.tagName.getText(tree) === 'code') return;
      text = node.text.trim();
    } else if (ts.isJsxAttribute(node) && textAttributes.has(node.name.getText()) && node.initializer && ts.isStringLiteral(node.initializer)) {
      text = node.initializer.text;
    }
    if (/[A-Za-z\u4e00-\u9fff]{2}/.test(text) && !allowed.has(text)) {
      issues.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, text });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

visitFolder('app');
visitFolder('components');
console.log(JSON.stringify({ files, issues }, null, 2));
if (issues.length) process.exitCode = 1;
