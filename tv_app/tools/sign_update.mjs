// Offline release maintainer tool. Never copy the signing key into a channel.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
const args=process.argv.slice(2);
const allowed=new Set(['--key','--elf','--embedded-elf','--out','--version','--build','--min-fw','--max-fw']);
const opts=new Map();
for(let i=0;i<args.length;i+=2) {
  if(!allowed.has(args[i]) || opts.has(args[i]) || !args[i+1]) throw Error('Unexpected or duplicate argument');
  opts.set(args[i],args[i+1]);
}
function get(key){
  if(!opts.has(key))throw Error('Missing '+key);
  return opts.get(key);
}
function uint(key){
  const value=opts.get(key)??'0';
  if(!/^(?:0|[1-9]\d{0,9})$/.test(value)||Number(value)>0xffffffff)throw Error('Invalid '+key);
  return Number(value);
}
const ver=get('--version'),build=uint('--build'),min=uint('--min-fw'),max=uint('--max-fw');
if(!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){2}$/.test(ver)||!build||(max&&max<min))
  throw Error('Invalid version, build or firmware range');
const b=readFileSync(get('--elf'));
if(b.length<64||b.length>8388608||b.readUInt32LE(0)!==0x464c457f||b[4]!==2||b[5]!==1||
   b.readUInt16LE(18)!==62||!b.includes(Buffer.from('PSSTATS-CONNECT/'+ver+'/'+build+'\0')))
  throw Error('Expected a matching PSStats Connect x86_64 ELF');
const key=get('--key');
const signer=createPrivateKey(readFileSync(key==='-'?0:key));
const pub=createPublicKey(signer).export({format:'jwk'});
const pinned=Buffer.from((readFileSync(new URL('../src/update_public.h',import.meta.url),'utf8').match(/0x[0-9a-f]{2}/g)??[]).map(Number));
if(pub.crv!=='P-256'||!pinned.equals(Buffer.concat([Buffer.of(4),Buffer.from(pub.x,'base64url'),Buffer.from(pub.y,'base64url')])))
  throw Error('Signer does not match this update channel');
function signed(prefix,bytes) {
  const body=[prefix,'version='+ver,'build='+build,'size='+bytes.length,
    'sha256='+createHash('sha256').update(bytes).digest('hex'),'min_fw='+min,'max_fw='+max,''].join('\n');
  const signature=sign('sha256',Buffer.from(body),signer);
  return Buffer.from(body+'signature='+signature.toString('hex')+'\n');
}
// Only append. No changes to ELF headers, segment offsets or executable bytes.
// The channel signature still covers the entire file, including the receipt.
let file=b;
if(opts.has('--embedded-elf')){
  if(b.subarray(-8).equals(Buffer.from('PSSTATS1')))
    throw Error('The input already contains a receipt');
  const inner=signed('PSStats-Receipt-v1',b);
  const tail=Buffer.alloc(12);
  tail.writeUInt32LE(inner.length);
  tail.write('PSSTATS1',4,'ascii');
  file=Buffer.concat([b,inner,tail]);
  if(inner.length>2048||file.length>8388608)throw Error('Signed ELF exceeds the supported size');
  writeFileSync(get('--embedded-elf'),file,{flag:'wx'});
}
writeFileSync(get('--out'),signed('PSStats-Connect',file),{flag:'wx'});
