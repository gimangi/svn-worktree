'use strict';
/**
 * Build dist/svn-worktree-<version>.vsix without npm/vsce (a VSIX is an OPC zip).
 *   scripts\build-vsix.cmd
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const INCLUDE = ['package.json', 'README.md', 'LICENSE', 'media', 'src'];
const CONFIG = 'svnwt.config.json';

function walk(rel, out) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return;
  if (fs.statSync(abs).isDirectory()) for (const n of fs.readdirSync(abs)) walk(path.join(rel, n), out);
  else out.push(rel.split(path.sep).join('/'));
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const manifest = (ver, publisher = pkg.publisher) => `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(ver)}" Publisher="${esc(publisher)}" />
    <DisplayName>${esc(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description)}</Description>
    <Tags>${esc((pkg.keywords || []).join(','))}</Tags>
    <Categories>${esc((pkg.categories || []).join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
    </Properties>
    <License>extension/LICENSE</License>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
`;

const MIME = {
  json: 'application/json', vsixmanifest: 'text/xml', js: 'application/javascript', md: 'text/markdown',
  png: 'image/png', svg: 'image/svg+xml', txt: 'text/plain', cmd: 'text/plain',
};

/**
 * [Content_Types].xml valid for strict OPC readers (System.IO.Packaging): one Default per extension
 * (OPC spelling without the dot) and an Override for files without an extension.
 */
function contentTypesFor(names) {
  const exts = new Set();
  const overrides = [];
  for (const n of names) {
    const base = n.split('/').pop();
    const dot = base.lastIndexOf('.');
    if (dot <= 0) overrides.push(n);
    else exts.add(base.slice(dot + 1).toLowerCase());
  }
  const lines = [];
  for (const e of [...exts].sort()) {
    const ct = MIME[e] || 'application/octet-stream';
    lines.push(`  <Default Extension="${e}" ContentType="${ct}" />`);
  }
  for (const n of overrides) lines.push(`  <Override PartName="/${esc(n)}" ContentType="text/plain" />`);
  return `<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n${lines.join('\n')}\n</Types>\n`;
}

const { zip } = require('./zip');

/**
 * @param {{publicBuild?:boolean, configFile?:string, outDir?:string, version?:string, publisher?:string}} [opts] version, publisher: tests only
 * @returns {{out:string, files:number, config:string|null}} config: the update URL packed, or null
 */
function build(opts = {}) {
  const files = [];
  for (const i of INCLUDE) walk(i, files);
  const version = opts.version || pkg.version;
  const publisher = opts.publisher || pkg.publisher;
  const entries = files.map((f) => {
    let data = fs.readFileSync(path.join(root, f));
    if (f === 'package.json' && version !== pkg.version) data = Buffer.from(data.toString('utf8').replace(/("version"\s*:\s*")[^"]+"/, `$1${version}"`));
    if (f === 'package.json' && publisher !== pkg.publisher) data = Buffer.from(data.toString('utf8').replace(/("publisher"\s*:\s*")[^"]+"/, `$1${publisher}"`));
    return { name: 'extension/' + f, data };
  });
  let config = null;
  const configFile = opts.configFile || path.join(root, CONFIG);
  if (!opts.publicBuild && fs.existsSync(configFile)) {
    const data = fs.readFileSync(configFile);
    const j = JSON.parse(data.toString('utf8').replace(/^﻿/, '')); // a broken file fails the build, not the update later
    if (!j || typeof j.updateUrl !== 'string' || !j.updateUrl.trim()) throw new Error(`${CONFIG}: "updateUrl" 이 없습니다.`);
    config = j.updateUrl.trim();
    entries.push({ name: 'extension/' + CONFIG, data });
  }
  const partNames = ['extension.vsixmanifest', ...entries.map((e) => e.name)];
  const all = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesFor(partNames)) },
    { name: 'extension.vsixmanifest', data: Buffer.from(manifest(version, publisher)) },
    ...entries,
  ];
  const outDir = opts.outDir || path.join(root, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${pkg.name}-${version}.vsix`);
  fs.writeFileSync(out, zip(all));
  return { out, files: entries.length, config };
}

if (require.main === module) {
  const r = build({ publicBuild: process.argv.includes('--public') });
  console.log(`${r.out}  (${r.files} files, ${fs.statSync(r.out).size} bytes)`);
  console.log(r.config ? `  업데이트 위치 포함 (${CONFIG}): ${r.config}` : `  업데이트 위치 없음 (${CONFIG} ${process.argv.includes('--public') ? '제외' : '없음'}) — 자동 업데이트하지 않는 빌드`);
}

module.exports = { build, CONFIG };
