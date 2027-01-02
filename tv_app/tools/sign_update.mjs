// Offline release maintainer tool. Never copy the signing key into a channel.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
const args=process.argv.slice(2);
const allowed=new Set(['--key','--elf','--out','--version','--build','--min-fw','--max-fw']);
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
const body=['PSStats-Connect','version='+ver,'build='+build,'size='+b.length,
  'sha256='+createHash('sha256').update(b).digest('hex'),'min_fw='+min,'max_fw='+max,''].join('\n');
const key=get('--key');
const signer=createPrivateKey(readFileSync(key==='-'?0:key));
const pub=createPublicKey(signer).export({format:'jwk'});
const pinned=Buffer.from((readFileSync(new URL('../src/update_public.h',import.meta.url),'utf8').match(/0x[0-9a-f]{2}/g)??[]).map(Number));
if(pub.crv!=='P-256'||!pinned.equals(Buffer.concat([Buffer.of(4),Buffer.from(pub.x,'base64url'),Buffer.from(pub.y,'base64url')])))
  throw Error('Signer does not match this update channel');
const signature=sign('sha256',Buffer.from(body),signer);
writeFileSync(get('--out'),body+'signature='+signature.toString('hex')+'\n',{flag:'wx'});
