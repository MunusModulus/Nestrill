'use strict';
// Bounded Thompson NFA. No user-supplied expression is ever executed by the
// JS backtracking engine as a whole. Atom regexes consume exactly one code point.
// Supported: literals, classes, dot, \d\w\s and inverses, anchors, groups,
// alternation, ?, *, +, {m,n}. No lookaround, backreferences or inline flags.
const MAX_PATTERN=120, MAX_STATES=192, MAX_REPEAT=32;
function compile(pattern,{ignoreCase=true}={}){
 if(typeof pattern!=='string'||!pattern.trim()||pattern.length>MAX_PATTERN||/[\x00-\x1f\x7f]/.test(pattern))throw Error('正規表現は空欄不可、120文字以内です');
 const chars=Array.from(pattern);let i=0;
 const error=()=>{throw Error('正規表現が不正、または未対応の構文です（先読み・後読み・後方参照などは不可）')};
 const flags=ignoreCase?'iu':'u';
 function atomTest(src){let r;try{r=new RegExp('^(?:'+src+')$',flags)}catch{error()}return c=>r.test(c)}
 function escaped(){const c=chars[i++];if(!c||!/[dDwWsS\\^$.*+?()[\]{}|/\-]/.test(c))error();return '\\'+c}
 function atom(){
  const c=chars[i++];if(!c)error();
  if(c==='('){if(chars[i]==='?'){if(chars[i+1]!==':')error();i+=2}const n=alternation();if(chars[i++]!==')')error();return n}
  if(c==='^'||c==='$')return {kind:c};
  if(c==='['){let src='[',closed=false;while(i<chars.length){const x=chars[i++];if(x==='\\')src+=escaped();else if(x===']'){src+=x;closed=true;break}else{if(x==='[')error();src+=x}}if(!closed)error();return {kind:'char',test:atomTest(src)}}
  if(c==='\\'){if(chars[i]==='b'||chars[i]==='B')return {kind:'word',negate:chars[i++]==='B'};return {kind:'char',test:atomTest(escaped())}};
  if(c==='.')return {kind:'char',test:atomTest('.')};
  if(')*+?{}]|'.includes(c))error();
  return {kind:'char',test:atomTest(c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))};
 }
 function term(){let a=atom(),min,max;const c=chars[i];
  if(c==='?'||c==='*'||c==='+'){i++;min=c==='+'?1:0;max=c==='?'?1:Infinity}
  else if(c==='{'){const m=/^\{(\d{1,2})(?:,(\d{0,2}))?\}/.exec(chars.slice(i).join(''));if(!m)error();i+=m[0].length;min=Number(m[1]);max=m[2]===undefined?min:m[2]===''?Infinity:Number(m[2]);if(min>MAX_REPEAT||max!==Infinity&&(max>MAX_REPEAT||max<min))throw Error('繰り返し回数は32以下で指定してください')}
  else return a;
  if(a.kind==='^'||a.kind==='$'||a.kind==='word'||['?','*','+','{'].includes(chars[i]))error();return {kind:'repeat',a,min,max};
 }
 function sequence(){const nodes=[];while(i<chars.length&&![')', '|'].includes(chars[i]))nodes.push(term());if(!nodes.length)error();return {kind:'seq',nodes}}
 function alternation(){const nodes=[sequence()];while(chars[i]==='|'){i++;nodes.push(sequence())}return nodes.length===1?nodes[0]:{kind:'alt',nodes}}
 const ast=alternation();if(i!==chars.length)error();
 const states=[];function state(kind,extra={}){if(states.length>=MAX_STATES)throw Error('正規表現が複雑すぎます（192状態まで）');const s={id:states.length,kind,...extra};states.push(s);return s}
 const accept=state('accept');
 let buildCalls=0;function build(n,next){if(++buildCalls>2048)throw Error('正規表現が複雑すぎます');switch(n.kind){
  case 'char':return state('char',{test:n.test,next});
  case '^':case '$':return state(n.kind,{next});
  case 'word':return state('word',{next,negate:n.negate});
  case 'seq':for(let j=n.nodes.length-1;j>=0;j--)next=build(n.nodes[j],next);return next;
  case 'alt':return state('split',{nexts:n.nodes.map(x=>build(x,next))});
  case 'repeat':{
   if(n.max===Infinity){const loop=state('split',{nexts:[]});loop.nexts=[next,build(n.a,loop)];next=loop}
   else for(let j=n.min;j<n.max;j++){const tail=next;next=state('split',{nexts:[tail,build(n.a,tail)]})}
   for(let j=0;j<n.min;j++)next=build(n.a,next);return next;
  }
  default:error();
 }}
 const start=build(ast,accept),word=atomTest('\\w');
 function test(value){const text=Array.from(String(value??''));const seen=new Int32Array(states.length);let epoch=1,active=[];
  function add(s,position,target){if(seen[s.id]===epoch)return;seen[s.id]=epoch;
   if(s.kind==='split'){for(const t of s.nexts)add(t,position,target)}
   else if(s.kind==='^'){if(position===0)add(s.next,position,target)}
   else if(s.kind==='$'){if(position===text.length)add(s.next,position,target)}
   else if(s.kind==='word'){const boundary=Boolean(position>0&&word(text[position-1]))!==Boolean(position<text.length&&word(text[position]));if(boundary!==s.negate)add(s.next,position,target)}
   else target.push(s);
  }
  for(let pos=0;pos<=text.length;pos++){
   add(start,pos,active);
   if(active.some(s=>s.kind==='accept'))return true;
   if(pos===text.length)break;
   const next=[];epoch++;for(const s of active)if(s.kind==='char'&&s.test(text[pos]))add(s.next,pos+1,next);active=next;
  }return false;
 }
 if(test(''))throw Error('空文字にも一致する正規表現は登録できません');
 return {test,states:states.length};
}
const SCOPE_PREFIX=/^regex:(host|path):/;
function parseScope(value){const m=SCOPE_PREFIX.exec(value);if(!m)return null;const pattern=value.slice(m[0].length);return {kind:m[1],pattern,matcher:compile(pattern,{ignoreCase:m[1]==='host'})}}
function scopeMatch(compiled,host,path){if(!host)return false;return compiled.kind==='host'?compiled.matcher.test(host):!!path&&compiled.matcher.test(host+path)}
// A preview is deliberately independent of already saved hide/exclusion rules.
// Counts include at most 20,000 recent profile-owned RSS articles; never mutate.
function preview(db,pid,match){
 const rows=db.prepare('SELECT a.title,a.url FROM articles a JOIN profile_feeds pf ON pf.feed_id=a.feed_id WHERE pf.profile_id=? ORDER BY a.published DESC,a.id DESC LIMIT 20001').iterate(pid);
 let count=0,checked=0,limited=false,reason='';const samples=[],start=performance.now();
 for(const x of rows){if(checked>=20000){limited=true;reason='count';break}if(checked&&performance.now()-start>1200){limited=true;reason='time';break}checked++;if(match(x)){count++;if(samples.length<5)samples.push({title:x.title})}}
 return {count,checked,limited,reason,samples};
}
module.exports={compile,parseScope,scopeMatch,preview,SCOPE_PREFIX};
