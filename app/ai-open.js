'use strict';
// Nestrill-Next: navigation-confirmed, very weak inferred-interest evidence.
// The browser always opens an encrypted Nestrill link, whose GET performs the
// redirect AND records the event. It does not guess from drag/click events.
const fs=require('node:fs');
const path=require('node:path');
const {createHash,createCipheriv,createDecipheriv,randomBytes}=require('node:crypto');
const AGE_MS=7*86400000; // Old tabs should work for a week without reloading.
const SECRET_AGE_MS=2*60*60*1000;
const RETAIN_MS=180*86400000;
const DAILY_MS=24*60*60*1000;
const isHttpUrl=s=>{try{const u=new URL(s);return (u.protocol==='https:'||u.protocol==='http:')&&!u.username&&!u.password&&s.length<2100}catch{return false}};
const hashSecret=s=>createHash('sha256').update(String(s)).digest('hex');

// RC02: Google article URL resolution is disabled. Only the original RSS URL
// is used; neither link generation, navigation, nor preview can call Google RPC.
function create({db,dataDir,secretId,secretSessions}){
 const keyPath=path.join(dataDir,'ai-open-link.key');
 let key;
 if(fs.existsSync(keyPath)){key=Buffer.from(fs.readFileSync(keyPath,'utf8').trim(),'base64');if(key.length!==32)throw Error('AI open-link key has invalid length')}
 else{key=randomBytes(32);try{fs.writeFileSync(keyPath,key.toString('base64'),{flag:'wx',mode:0o600})}
  catch(e){if(e.code!=='EEXIST')throw e;key=Buffer.from(fs.readFileSync(keyPath,'utf8').trim(),'base64')}}
 db.exec(`CREATE TABLE IF NOT EXISTS ai_article_open_signals(
   profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
   kind TEXT NOT NULL CHECK(kind IN ('rss','youtube')),
   item_id TEXT NOT NULL,title TEXT NOT NULL,
   first_opened_at INTEGER NOT NULL,last_opened_at INTEGER NOT NULL,
   open_days INTEGER NOT NULL DEFAULT 1,
   PRIMARY KEY(profile_id,kind,item_id));
 CREATE INDEX IF NOT EXISTS idx_ai_open_recent ON ai_article_open_signals(profile_id,last_opened_at DESC);`);
 db.prepare('DELETE FROM ai_article_open_signals WHERE last_opened_at < ?').run(Date.now()-RETAIN_MS);
 function href(pid,kind,item,req){
  const url=String(item?.url||''),title=String(item?.title||'').slice(0,250),id=String(item?.id??'');
  if(!isHttpUrl(url)||!['rss','youtube'].includes(kind)||!id||id.length>120)return url;
  if(!Number.isSafeInteger(pid)||pid<=0)return url;
  const secret=pid===secretId;
  if(secret&&(!req._secret||!req._secretToken))return url;
  const record={v:1,pid,kind,id,title,url,expires:Date.now()+(secret?SECRET_AGE_MS:AGE_MS),
   ...(secret?{secretHash:hashSecret(req._secretToken)}:{})};
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()]);
  const token=Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
  return '/api/ai/open/'+token;
 }
 function decode(token){
  if(!/^[a-zA-Z0-9_-]{40,5000}$/.test(token))return null;
  try{
   const buf=Buffer.from(token,'base64url');if(buf.length<30)return null;
   const dec=createDecipheriv('aes-256-gcm',key,buf.subarray(0,12));dec.setAuthTag(buf.subarray(12,28));
   const value=JSON.parse(Buffer.concat([dec.update(buf.subarray(28)),dec.final()]).toString('utf8'));
   if(value.v!==1||!Number.isSafeInteger(value.pid)||value.pid<=0||
    !['rss','youtube'].includes(value.kind)||typeof value.id!=='string'||value.id.length>120||
    typeof value.title!=='string'||value.title.length>250||!isHttpUrl(value.url)||
    typeof value.expires!=='number'||value.expires<Date.now()||value.expires>Date.now()+AGE_MS)return null;
   if(value.pid===secretId){
    if(!value.secretHash||!([...secretSessions].some(([secret,expires])=>expires>Date.now()&&hashSecret(secret)===value.secretHash)))return null;
   }else if(value.secretHash||!db.prepare('SELECT 1 FROM profiles WHERE id=? AND is_secret=0').get(value.pid))return null;
   return value;
  }catch{return null}
 }
 function record(v){
  const now=Date.now();const row=db.prepare('SELECT last_opened_at FROM ai_article_open_signals WHERE profile_id=? AND kind=? AND item_id=?').get(v.pid,v.kind,v.id);
  if(row&&now-row.last_opened_at<DAILY_MS)return false;
  db.prepare(`INSERT INTO ai_article_open_signals(profile_id,kind,item_id,title,first_opened_at,last_opened_at,open_days)
   VALUES(?,?,?,?,?,?,1) ON CONFLICT(profile_id,kind,item_id) DO UPDATE SET
   title=excluded.title,last_opened_at=excluded.last_opened_at,open_days=MIN(ai_article_open_signals.open_days+1,30)`)
   .run(v.pid,v.kind,v.id,v.title,now,now);
  return true;
 }
 function handle(req,res,token){
  const v=decode(token);if(!v){res.writeHead(410,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end('リンクの有効期限が切れています。Nestrillのページを再読み込みしてください。');return}
  const prefetch=String(req.headers.purpose||'')+' '+String(req.headers['sec-purpose']||'');
  // Do not learn from speculative loads; only from actual navigation attempts.
  const dest=String(req.headers['sec-fetch-dest']||'');const mode=String(req.headers['sec-fetch-mode']||'');
  const realNavigation=!/prefetch|prerender/i.test(prefetch)&&(!dest||dest==='document')&&(!mode||mode==='navigate');
  if(realNavigation)record(v);
  res.writeHead(302,{'Location':v.url,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
   'X-Nestrill-Link-Mode':'google-original',
   'X-Content-Type-Options':'nosniff'});res.end();
 }
 function evidence(pid){return db.prepare(`SELECT kind,title,last_opened_at AS updated_at FROM ai_article_open_signals
   WHERE profile_id=? AND last_opened_at>? ORDER BY last_opened_at DESC LIMIT 6`).all(pid,Date.now()-90*86400000)}
 function stamp(pid){return Number(db.prepare('SELECT MAX(last_opened_at) AS value FROM ai_article_open_signals WHERE profile_id=?').get(pid)?.value)||0}
 function status(pid){const row=db.prepare('SELECT COUNT(*) AS total,MAX(last_opened_at) AS latest FROM ai_article_open_signals WHERE profile_id=?').get(pid);
  return {total:row?.total||0,lastOpenedAt:row?.latest||0,weakOnly:true};}
 function reset(pid,expectedTotal){
  if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(expectedTotal)||expectedTotal<0)throw Error('リセット条件が不正です');
  // Only the currently authenticated profile is affected. Feedback and article state are untouched.
  const before=status(pid);
  if(before.total!==expectedTotal)throw Error('記録件数が変更されました。更新してから再確認してください');
  const result=db.prepare('DELETE FROM ai_article_open_signals WHERE profile_id=?').run(pid);
  return {...status(pid),deleted:Number(result.changes)};
 }
 function newsLookup(){return {status:'unsupported',reason:'GOOGLE_RESOLUTION_DISABLED'};}
 return {href,handle,evidence,stamp,status,reset,newsLookup};
}
module.exports={create};
