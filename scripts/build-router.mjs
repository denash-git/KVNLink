import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist', 'kvn-link-router');
const archivePath = path.join(root, 'dist', 'kvn-link-router.tar.gz');
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

function toLf(text) {
  return text.replace(/\r\n/g, '\n');
}

function tarEntry(name, data, mode) {
  const header = Buffer.alloc(512, 0);
  const writeStr = (offset, value) => header.write(value, offset, 'utf8');
  writeStr(0, name);
  writeStr(100, mode);
  writeStr(108, '0000000');
  writeStr(116, '0000000');
  writeStr(124, data.length.toString(8).padStart(11, '0'));
  writeStr(136, Math.floor(Date.now() / 1000).toString(8).padStart(11, '0'));
  writeStr(148, '        ');
  writeStr(156, '0');
  writeStr(257, 'ustar\0');
  writeStr(263, '00');
  let sum = 0;
  for (const b of header) sum += b;
  writeStr(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return [header, data, pad];
}

await rm(distDir, { recursive: true, force: true });
await mkdir(path.join(distDir, 'www'), { recursive: true });

for (const file of await readdir(path.join(root, 'public'))) {
  const src = path.join(root, 'public', file);
  const dst = path.join(distDir, 'www', file);
  if (file === 'index.html') {
    const html = await readFile(src, 'utf8');
    await writeFile(dst, toLf(html.replaceAll('{{VERSION}}', version)), 'utf8');
  } else if (['app.js', 'config.js', 'keenetic.js'].includes(file)) {
    const js = await readFile(src, 'utf8');
    const stamped = js
      .replaceAll("'./config.js'", `'./config.js?v=${version}'`)
      .replaceAll("'./keenetic.js'", `'./keenetic.js?v=${version}'`)
      .replaceAll("'./protocols.js'", `'./protocols.js?v=${version}'`);
    await writeFile(dst, toLf(stamped), 'utf8');
  } else {
    await cp(src, dst);
  }
}

await writeFile(path.join(distDir, 'www', 'api.sh'), toLf(await readFile(path.join(root, 'router', 'api.sh'), 'utf8')), 'utf8');
await writeFile(path.join(distDir, 'www', 'version'), `${version}\n`, 'utf8');

const routerFiles = [
  ['kvn-link.sh', '0000755'],
  ['setup-manual.sh', '0000755'],
  ['90-kvn-link.conf', '0000644'],
];
for (const [file] of routerFiles) {
  const text = await readFile(path.join(root, 'router', file), 'utf8');
  await writeFile(path.join(distDir, file), toLf(text), 'utf8');
}

const chunks = [];
for (const file of await readdir(path.join(distDir, 'www'))) {
  const data = await readFile(path.join(distDir, 'www', file));
  chunks.push(...tarEntry(`kvn-link-router/www/${file}`, data, file === 'api.sh' ? '0000755' : '0000644'));
}
for (const [file, mode] of routerFiles) {
  const data = await readFile(path.join(distDir, file));
  chunks.push(...tarEntry(`kvn-link-router/${file}`, data, mode));
}
chunks.push(Buffer.alloc(1024, 0));

await writeFile(archivePath, gzipSync(Buffer.concat(chunks)));
console.log(`Built ${path.relative(root, archivePath)} (v${version})`);
