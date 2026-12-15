// يزرع حساب المؤسس ويربط ريلزات ابو تيم الأصلية بمعرفات ثابتة r1..r29
// ضع ملفات الفيديو الأصلية في uploads/ بنفس أسمائها قبل التشغيل.
require('dotenv').config();
const bcrypt=require('bcryptjs'),{Pool}=require('pg'),fs=require('fs'),path=require('path');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
(async()=>{
 const schema=fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8');
 await pool.query(schema);
 const hash=await bcrypt.hash(process.env.FOUNDER_PASSWORD||'change-me-now',12);
 const{rows}=await pool.query(`INSERT INTO users(username,display_name,password_hash,is_founder,bio)
  VALUES('wasal01','ابو تيم',$1,true,'مؤسس وصال') ON CONFLICT(username) DO UPDATE SET is_founder=true RETURNING id`,[hash]);
 const uid=rows[0].id,manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'reels-manifest.json'),'utf8'));
 for(const r of manifest){
  await pool.query(`INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename,duration_seconds)
   VALUES($1,$2,'reel',$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`,
   [r.id,uid,r.caption,'/media/'+r.original_filename,r.original_filename,r.duration_seconds||null]);
 }
 console.log('seed done:',manifest.length,'reels');await pool.end();
})();
