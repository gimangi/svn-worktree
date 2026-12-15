'use strict';
/**
 * UI wording that must not come back (the user's rule: no how-to lines, a tooltip names what the click does): a screen
 * does not say that things "will show up here" or what "누르면" does. Looks at the strings of the extension's own UI
 * (src/ext, package.json); text sent to models (src/mcp, prompts) is another audience.
 *   set ELECTRON_RUN_AS_NODE=1 & "<Code.exe>" test\\ui-copy.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BAD = [
  [/누르면|눌러서|클릭하면/, 'what a click does goes in the tooltip as the action itself ("모두 반영"), not as "누르면 …"'],
  [/(여기|아래|이곳)에 (표시|나타)/, 'no "… 하면 여기에 표시됩니다": the screen shows it when it is there'],
];
const files = [...fs.readdirSync(path.join(ROOT, 'src', 'ext')).filter((f) => f.endsWith('.js')).map((f) => path.join('src', 'ext', f)), 'package.json'];
const found = [];
for (const f of files) {
  fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // a comment
    for (const [re, why] of BAD) { const m = re.exec(line); if (m) found.push(`${f}:${i + 1}: "${m[0]}" (${why})\n    ${line.trim().slice(0, 160)}`); }
  });
}
if (found.length) { console.error(found.join('\n')); console.error(`# ${found.length} found`); process.exit(1); }
console.log(`  ok 1 - no how-to wording in the UI strings (${files.length} files)`);
console.log('# all 1 passed');
