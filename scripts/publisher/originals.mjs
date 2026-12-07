// Authenticate SDK producer and target, then compare every frozen installed original.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {authenticateMember,authenticateProduction,publicBytes,stagingArchive} from './authentication.mjs';
import {i18nPackage,pinSigner,pinnedMembers,protocolPackage,registryTarball,unifiedMembers,unifiedRelease,unifiedSigner} from './sdk-signer.mjs';
const hash=(bytes,algorithm='sha256')=>createHash(algorithm).update(bytes).digest(algorithm==='sha512'?'base64':'hex');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
export const digestNames=['JOURNAL_TRUST_ASSET_SHA256'];
export function protectedHashes(env=process.env) {
 assert.match(env.JOURNAL_TRUST_ASSET_SHA256??'',/^[a-f0-9]{64}$/,'protected JOURNAL_TRUST_ASSET_SHA256 required');
 return {JOURNAL_TRUST_ASSET_SHA256:env.JOURNAL_TRUST_ASSET_SHA256};
}
export function originalMembers(bytes) {
 if(typeof bytes==='string')bytes=readFileSync(bytes);
 return JSON.parse(execFileSync('python3',['-B',fileURLToPath(new URL('./archive-members.py',import.meta.url))],{input:bytes,encoding:'utf8',maxBuffer:16*1024*1024}));
}
function member(bytes,path) {
 assert(originalMembers(bytes).some(m=>m.path===path),'missing SDK original');
 return execFileSync('tar',['-xOzf','-',`package/${path}`],{input:bytes,maxBuffer:128*1024*1024});
}
async function regular(root,path) {
 assert(/^vendor\/[\w.-]+\.tgz$/.test(path)||/^config\/next-trust\/(staging|production)\.json$/.test(path),'unsafe original path');
 const full=join(root,path);assert((await lstat(full)).isFile()&&await realpath(full)===full,'nonregular original');return readFile(full);
}
export async function installedMembers(root,ignored=new Set()) {
 const rows=[];
 async function walk(dir,prefix='') {
  for(const name of await readdir(dir)) {
   const path=join(dir,name),rel=prefix+name,stat=await lstat(path);if(ignored.has(rel))continue;
   assert(!stat.isSymbolicLink(),'installed original symlink');
   if(stat.isDirectory())await walk(path,rel+'/');
   else {assert(stat.isFile()&&stat.size<=128*1024*1024&&rows.length<10000,'installed original bound');const bytes=await readFile(path);rows.push({path:rel,bytes:bytes.length,sha256:hash(bytes)});}
  }
 }
 await walk(root);return rows.sort((a,b)=>a.path<b.path?-1:1);
}
export async function productionPin(root) {
 const pkg=await json(join(root,'package.json')),spec=pkg.dependencies['@mdbase-dev/sdk'];
 assert.match(spec,/^file:vendor\/[\w.-]+\.tgz$/,'committed SDK original required');
 const path=spec.slice(5),pins=[];
 for(const name of await readdir(join(root,'vendor')))if(/^sdk-production-[\w.-]+\.json$/.test(name)) {
  const pin=await json(join(root,'vendor',name));if(pin.artifact===path.slice(7)&&pin.environment==='production')pins.push(pin);
 }
 assert.equal(pins.length,1,'unique production SDK pin required');const pin=pins[0],bytes=await regular(root,path);
 assert.equal(pin.sha256,hash(bytes),'committed SDK archive mismatch');assert.equal(pin.bytes,bytes.length);assert.equal(pin.sri,'sha512-'+hash(bytes,'sha512'));
 // The receipt names its signer: legacy originals or the unified publisher's exact version tag.
 const signer=pinSigner(pin);assert(signer,'production publication identity');return {pin,bytes,spec,signer};
}
// A unified SDK takes its protocol from npm at its own version and bundles
// none; it carries the release record of the candidate it was promoted from.
export function assertUnifiedSdk(manifest,pin) {
 assert.equal(manifest.dependencies?.[protocolPackage],pin.version,'unified SDK must depend on the protocol at its own version');
 assert(!manifest.bundleDependencies?.length&&!manifest.bundledDependencies?.length&&!pin.bundledDependencies?.length,'unified SDK must bundle nothing');
 assert(unifiedRelease(manifest,pin.version,pin.sourceCommit),'unified SDK release record');
}
// A unified release's members: the root pins the protocol and UI at the SDK's
// version, and the frozen lock installs all three (i18n through the UI's peer)
// from the registry at that version. Returns each member's locked integrity.
export function unifiedMemberPins(pkg,lock,pin) {
 const integrities={};
 for(const name of unifiedMembers) {
  if(pinnedMembers.includes(name))assert.equal(pkg.dependencies?.[name],pin.version,`${name} must be pinned at the SDK release version`);
  else for(const section of ['dependencies','devDependencies','optionalDependencies'])assert.equal(pkg[section]?.[name],undefined,`${name} comes through the UI, not a root pin`);
  const entry=lock.packages?.['node_modules/'+name];
  assert(entry&&!entry.link,`frozen ${name} install required`);
  assert.equal(entry.version,pin.version,`frozen ${name} must be the SDK release version`);
  assert.equal(entry.resolved,registryTarball(name,pin.version),`frozen ${name} tarball`);
  assert.match(entry.integrity??'',/^sha512-[A-Za-z0-9+/]+={0,2}$/,`frozen ${name} integrity required`);
  integrities[name]=entry.integrity;
 }
 return integrities;
}
/**
 * Offline SDK intake: the committed receipt and original, the frozen lock and
 * the installed production SDK's name and version. For a unified release,
 * every consumed member (protocol, UI, i18n) is pinned and locked at the SDK's
 * version and installed at it.
 */
export async function sdkIntake(root) {
 const {pin,bytes,spec,signer}=await productionPin(root),pkg=await json(join(root,'package.json')),lock=await json(join(root,'package-lock.json'));
 const sdkLock=lock.packages?.['node_modules/@mdbase-dev/sdk'];
 assert.equal(sdkLock?.resolved,spec,'frozen SDK original');assert.equal(sdkLock.integrity,pin.sri,'frozen SDK integrity');assert.equal(sdkLock.version,pin.version,'frozen SDK version');
 const archiveManifest=JSON.parse(member(bytes,'package.json'));
 assert.equal(archiveManifest.name,'@mdbase-dev/sdk','SDK archive identity');assert.equal(archiveManifest.version,pin.version,'SDK archive identity');
 const unified=signer===unifiedSigner;
 if(unified)assertUnifiedSdk(archiveManifest,pin);
 const members=unified?unifiedMemberPins(pkg,lock,pin):{};
 const installed=await json(join(root,'node_modules/@mdbase-dev/sdk/package.json'));
 assert.equal(installed.name,'@mdbase-dev/sdk','installed SDK name');assert.equal(installed.version,pin.version,'installed SDK version');
 if(unified)for(const name of unifiedMembers)assert.equal((await json(join(root,'node_modules',name,'package.json'))).version,pin.version,`installed ${name} version`);
 return {pin,signer,members};
}
export async function compareInstalled(root,archives) {
 for(const original of Object.values(archives)) {
  // A vendored original is re-read from the checkout; a registry original was
  // fetched and SRI-checked against the lock by loadOriginals, which recorded its members.
  let members;
  if(original.path){const bytes=await regular(root,original.path);assert.equal(hash(bytes),original.sha256,'comparison original changed');members=originalMembers(bytes);}
  else {assert(Array.isArray(original.members)&&original.members.length,'registry original members required');members=original.members;}
  const owns=path=>members.some(m=>m.path===path||m.path.startsWith(path+'/'));
  const ignored=!owns('node_modules')?new Set(['node_modules']):!owns('node_modules/.bin')?new Set(['node_modules/.bin']):new Set();
  const installed=await realpath(join(root,'node_modules',original.name));assert(!relative(root,installed).startsWith('..'),'originals outside checkout');
  assert.deepEqual(await installedMembers(installed,ignored),members,'ALL installed original members differ: '+original.name);
 }
}
// A direct dependency is either a committed vendor archive or, where allowed, an
// exact published registry version whose tarball must match the lock's integrity.
export async function directOriginal(root,pkg,lock,name,{registry,fetchImpl}) {
 const spec=pkg.dependencies[name],entry=lock.packages['node_modules/'+name];assert(entry,'locked original required: '+name);
 if(/^file:vendor\/[\w.-]+\.tgz$/.test(spec)) {
  const path=spec.slice(5),original=await regular(root,path);
  assert.equal(entry.resolved,spec);assert.equal(entry.integrity,'sha512-'+hash(original,'sha512'));return {original,path};
 }
 assert(registry,'committed original required: '+name);
 assert.match(spec,/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/,'exact published version required: '+name);
 assert.equal(entry.version,spec);assert.equal(entry.resolved,`https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${spec}.tgz`);
 const original=await publicBytes(entry.resolved,fetchImpl);
 assert.equal(entry.integrity,'sha512-'+hash(original,'sha512'),'registry original does not match the lock: '+name);return {original};
}
// A package the lock installs only through another package's peer (the unified
// UI's i18n): its exact registry tarball, matching the lock's integrity.
async function registryOriginal(lock,name,fetchImpl=fetch) {
 const entry=lock.packages['node_modules/'+name];assert(entry,'locked original required: '+name);
 assert.equal(entry.resolved,registryTarball(name,entry.version),'registry original required: '+name);
 const original=await publicBytes(entry.resolved,fetchImpl);
 assert.equal(entry.integrity,'sha512-'+hash(original,'sha512'),'registry original does not match the lock: '+name);return original;
}
// The SDK's offline-shell build writes mdbase-shell-register.js from a template
// literal. Derive the exact expected bytes from that authenticated generator as
// data (never executed) for Journal's root base. SDK 0.2.9 (Connect b5a8ee62) moved
// the template into offlineShellRegistration(worker, scope); earlier SDKs wrote it
// inline. Exactly one known generator must be present, with no other interpolation.
const shellRegistrationGenerators=[
 {source:/^function offlineShellRegistration\(worker, scope\) \{\n    return `([^`]*)`;\n\}$/gm,values:[['${JSON.stringify(worker)}','"/mdbase-shell-sw.js"'],['${JSON.stringify(scope)}','"/"']]},
 {source:/^ *await writeFile\(join\(directory, registrationFile\), `([^`]*)`\);$/gm,values:[['${JSON.stringify(base + workerFile)}','"/mdbase-shell-sw.js"'],['${JSON.stringify(base)}','"/"']]},
];
export function offlineShellRegistration(build) {
 const text=Buffer.from(build).toString('utf8');
 const found=shellRegistrationGenerators.flatMap(({source,values})=>[...text.matchAll(source)].map(([,template])=>({template,values})));
 assert.equal(found.length,1,'exactly one known SDK offline-shell registration generator required');
 let {template,values}=found[0];
 for(const [expression,value] of values) {assert(template.includes(expression),'SDK offline-shell registration interpolation missing');template=template.split(expression).join(value);}
 template=template.replaceAll('\\n','\n');
 assert(!template.includes('${')&&!template.includes('\\'),'unknown SDK offline-shell registration interpolation or escape');
 return template;
}
export async function loadOriginals({target,repoRoot,hashes,installed=false,fetchImpl=fetch,authenticate=authenticateProduction,stage=stagingArchive,authenticateNpmMember=authenticateMember}) {
 assert(['production','staging'].includes(target));protectedHashes(hashes);
 const {pin,bytes:production,spec,signer}=await productionPin(repoRoot),pkg=await json(join(repoRoot,'package.json'));
 const unified=signer===unifiedSigner;
 const lockBytes=await readFile(join(repoRoot,'package-lock.json')),lock=JSON.parse(lockBytes);
 assert.equal(lock.lockfileVersion,3);assert.deepEqual(lock.packages[''].dependencies,pkg.dependencies);assert.deepEqual(lock.packages[''].devDependencies,pkg.devDependencies);
 const sdkLock=lock.packages['node_modules/@mdbase-dev/sdk'];assert.equal(sdkLock.resolved,spec);assert.equal(sdkLock.integrity,pin.sri);assert.equal(sdkLock.version,pin.version);
 // A unified release's members come from npm at the SDK's version, signed by the same tag run and source.
 const members={};
 if(unified) {
  assertUnifiedSdk(JSON.parse(member(production,'package.json')),pin);
  for(const [name,integrity] of Object.entries(unifiedMemberPins(pkg,lock,pin)))members[name]=await authenticateNpmMember(name,pin,integrity,{fetchImpl});
 }
 const auth=await authenticate(pin,production,{fetchImpl});let bytes=production,authentication=auth,stagingUrl;
 if(target==='staging') {const verified=await stage(pin,{fetchImpl});bytes=verified.bytes;authentication=verified.authentication;stagingUrl=verified.path;assert.equal(authentication.source,pin.sourceCommit,'staging producer mismatch');}
 const archives={};
 const sdkPath=target==='production'?spec.slice(5):'vendor/sdk-staging.tgz';
 archives.sdk={name:'@mdbase-dev/sdk',path:sdkPath,bytes:bytes.length,sha256:hash(bytes),sri:'sha512-'+hash(bytes,'sha512')};
 // A unified release installs the protocol and UI pins and the UI's i18n peer
 // from the registry; a legacy one, the protocol its SDK bundles.
 for(const [key,name] of [['protocol',protocolPackage],['ui','@mdbase-dev/ui'],...(unified?[['i18n',i18nPackage]]:[])]) {
  const {original,path}=key==='i18n'?{original:await registryOriginal(lock,name,fetchImpl)}:await directOriginal(repoRoot,pkg,lock,name,{registry:key==='ui'||unified,fetchImpl});
  const entry=lock.packages['node_modules/'+name];
  const manifest=JSON.parse(member(original,'package.json'));assert.equal(manifest.name,name);assert.equal(manifest.version,entry.version);
  if(unified)assert.equal(entry.integrity,members[name].integrity,`${name} frozen integrity`);
  archives[key]=path?{name,path,bytes:original.length,sha256:hash(original),sri:entry.integrity}
   :{name,resolved:entry.resolved,bytes:original.length,sha256:hash(original),sri:entry.integrity,members:originalMembers(original)};
  // Every unified environment takes the protocol release from npm and bundles nothing.
  if(key==='protocol')for(const sdk of [production,bytes]) {
   const sdkPackage=JSON.parse(member(sdk,'package.json'));
   if(unified){assertUnifiedSdk(sdkPackage,pin);continue;}
   const protocolPath=sdkPackage.dependencies[name];assert.match(protocolPath,/^file:vendor\/[\w.-]+\.tgz$/);
   assert(member(sdk,protocolPath.slice(5)).equals(original),'direct protocol must equal authenticated SDK bundled original');
  }
 }
 const publication=(await json(join(repoRoot,'config/sdk-publication.json'))).sdkPublication,trust=publication.environments[target];
 const manifest=JSON.parse(member(bytes,'package.json')),provenance=JSON.parse(member(bytes,'dist/native/provenance.json'));
 assert.equal(manifest.name,trust.package);assert.equal(manifest.version,pin.version);assert.equal(provenance.schema,'mdbase-sdk/npm-publication/1');assert.equal(provenance.commit,pin.sourceCommit);assert.equal(provenance.environment,target);assert.deepEqual(provenance.trust,trust);
 const module=member(bytes,'dist/application/packaged-trust.js'),literal=/^const metadata = (\{.*\});$/m.exec(module.toString());assert(literal,'packaged trust literal');const release=JSON.parse(literal[1]);
 assert.equal(release.environment,target);assert.equal(release.cpOrigin,trust.cpOrigin);assert.equal(release.logOrigin,trust.logOrigin);assert.deepEqual(release.source,{repository:'mdbase-dev/mdbase-connect',commit:trust.sourceCommit,version:trust.sourceVersion});
 for(const digest of [release.assetSha256,trust.sha256,hash(await regular(repoRoot,`config/next-trust/${target}.json`))])assert.equal(digest,hashes.JOURNAL_TRUST_ASSET_SHA256,'protected trust hash mismatch');
 const assetPins=JSON.parse(member(bytes,'dist/application/asset-pins.json')),nativeAssets={};assert.deepEqual(assetPins.runtime,provenance.runtime);
 for(const [name,pin] of [['runtime.wasm',assetPins.runtime],['sqlite3.wasm',assetPins.sqlite],['sqlite3.js',assetPins.sqlite.initializer]]) {const original=member(bytes,'dist/native/'+name);assert.equal(pin.sha256,hash(original));assert.equal(pin.bytes,original.length);nativeAssets[name]={sha256:hash(original),bytes:original.length};}
 const runtime=member(bytes,'dist/offline-shell-worker.js').toString().replace(/\n\/\/# sourceMappingURL=.*$/m,'');
 const registration=offlineShellRegistration(member(bytes,'dist/offline-shell-build.js'));
 const offlineShell={runtime:{bytes:Buffer.byteLength(runtime),sha256:hash(runtime)},registration:{bytes:Buffer.byteLength(registration),sha256:hash(registration)}};
 if(installed)await compareInstalled(repoRoot,archives);
 return {environment:target,sdkSource:pin.sourceCommit,release,trust,nativeAssets,offlineShell,archives,authentication,...(unified?{members:Object.values(members)}:{}),trustModuleSha256:hash(module),lockSha256:hash(lockBytes),protectedHashes:hashes,stagingUrl,production:{path:spec.slice(5),sri:pin.sri,version:pin.version},appOrigin:target==='production'?'https://journal.mdbase.dev':'https://staging.mdbase-journal.pages.dev'};
}
