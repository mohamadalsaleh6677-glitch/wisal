require('dotenv').config();
const express=require('express'),cors=require('cors'),bcrypt=require('bcryptjs'),
jwt=require('jsonwebtoken'),multer=require('multer'),path=require('path'),fs=require('fs'),
{Pool}=require('pg');
const app=express(),pool=new Pool({connectionString:process.env.DATABASE_URL});
const SECRET=process.env.JWT_SECRET||'dev-only-change-me';
const UP=process.env.UPLOAD_DIR||'uploads';fs.mkdirSync(UP,{recursive:true});
app.use(cors());
pool.query(require('fs').readFileSync(require('path').join(__dirname,'schema.sql'),'utf8')).then(()=>console.log('schema ready')).catch(e=>console.error('schema',e.message));
app.use(express.static(require('path').join(__dirname,'..','public')));app.use(express.json({limit:'2mb'}));
app.get('/media/:file',async(req,res)=>{const{rows}=await pool.query('SELECT original_filename FROM posts WHERE media_path=$1',['/media/'+req.params.file]);
 const ext=(rows[0]?.original_filename||'').split('.').pop().toLowerCase();
 res.type(ext==='mp4'?'video/mp4':ext==='png'?'image/png':'image/jpeg');
 res.sendFile(path.resolve(UP,req.params.file))});
const upload=multer({dest:UP,limits:{fileSize:200*1024*1024}});
const auth=(req,res,next)=>{const t=(req.headers.authorization||'').replace('Bearer ','');
 try{req.user=jwt.verify(t,SECRET);next()}catch{res.status(401).json({error:'unauthorized'})}};
const pub=u=>({id:u.id,username:u.username,display_name:u.display_name,avatar_url:u.avatar_url,bio:u.bio,is_founder:u.is_founder});
app.get('/health',async(req,res)=>{try{await pool.query('select 1');res.json({ok:true,service:'wisal-backend'})}catch(e){res.status(500).json({ok:false})}});
app.post('/api/auth/register',async(req,res)=>{const{username,password,display_name}=req.body;
 if(!username||!password||password.length<6)return res.status(400).json({error:'username/password required'});
 const hash=await bcrypt.hash(password,12);
 try{const{rows}=await pool.query('INSERT INTO users(username,display_name,password_hash) VALUES($1,$2,$3) RETURNING *',[username,display_name||username,hash]);
 res.json({token:jwt.sign({id:rows[0].id,username},SECRET,{expiresIn:'30d'}),user:pub(rows[0])})}
 catch(e){res.status(409).json({error:'username taken'})}});
app.post('/api/auth/login',async(req,res)=>{const{username,password}=req.body;
 const{rows}=await pool.query('SELECT * FROM users WHERE username=$1',[username]);
 if(!rows[0]||!(await bcrypt.compare(password||'',rows[0].password_hash)))return res.status(401).json({error:'invalid login'});
 res.json({token:jwt.sign({id:rows[0].id,username},SECRET,{expiresIn:'30d'}),user:pub(rows[0])})});
app.post('/api/auth/founder',async(req,res)=>{if(req.body.username!=='wasal01')return res.status(401).json({error:'founder only'});
 const{rows}=await pool.query('SELECT * FROM users WHERE username=$1',['wasal01']);
 if(!rows[0])return res.sendStatus(404);
 res.json({token:jwt.sign({id:rows[0].id,username:'wasal01'},SECRET,{expiresIn:'30d'}),user:pub(rows[0])})});
app.get('/api/me',auth,async(req,res)=>{const{rows}=await pool.query('SELECT * FROM users WHERE id=$1',[req.user.id]);res.json(pub(rows[0]))});
app.patch('/api/me',auth,async(req,res)=>{const{display_name,bio,avatar_url}=req.body;
 const{rows}=await pool.query('UPDATE users SET display_name=COALESCE($2,display_name),bio=COALESCE($3,bio),avatar_url=COALESCE($4,avatar_url) WHERE id=$1 RETURNING *',[req.user.id,display_name,bio,avatar_url]);res.json(pub(rows[0]))});
app.get('/api/users/:username',async(req,res)=>{const{rows}=await pool.query('SELECT * FROM users WHERE username=$1',[req.params.username]);
 if(!rows[0])return res.sendStatus(404);const u=rows[0];
 const n=async(q)=>(await pool.query(q,[u.id])).rows[0].n;
 res.json({...pub(u),posts:+await n('SELECT count(*) n FROM posts WHERE user_id=$1'),followers:+await n('SELECT count(*) n FROM follows WHERE following_id=$1'),following:+await n('SELECT count(*) n FROM follows WHERE follower_id=$1')})});
app.get('/api/posts',async(req,res)=>{const kind=req.query.kind,limit=Math.min(+req.query.limit||30,100),off=+req.query.offset||0;
 const{rows}=await pool.query(`SELECT p.id,p.user_id,p.kind,p.caption,p.media_path,p.original_filename,p.duration_seconds,p.created_at,u.username,u.display_name,u.avatar_url
 FROM posts p JOIN users u ON u.id=p.user_id WHERE($1::text IS NULL OR p.kind=$1)
 ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`,[kind||null,limit,off]);
 for(const r of rows){r.likes=+(await pool.query('SELECT count(*) n FROM likes WHERE post_id=$1',[r.id])).rows[0].n;
 r.comments=+(await pool.query('SELECT count(*) n FROM comments WHERE post_id=$1',[r.id])).rows[0].n}
 res.json(rows)});
app.post('/api/posts',auth,upload.single('media'),async(req,res)=>{
 const id=req.body.id||('p'+Date.now()),kind=req.body.kind||(req.file&&req.file.mimetype.startsWith('video')?'reel':'photo');
 const media=req.file?'/media/'+req.file.filename:null;
 const{rows}=await pool.query('INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
 [id,req.user.id,kind,req.body.caption||'',media,req.file?req.file.originalname:null]);res.status(201).json(rows[0])});
app.post('/api/posts/:id/like',auth,async(req,res)=>{await pool.query('INSERT INTO likes VALUES($1,$2) ON CONFLICT DO NOTHING',[req.user.id,req.params.id]);res.json({liked:true})});
app.delete('/api/posts/:id/like',auth,async(req,res)=>{await pool.query('DELETE FROM likes WHERE user_id=$1 AND post_id=$2',[req.user.id,req.params.id]);res.json({liked:false})});
app.post('/api/posts/:id/save',auth,async(req,res)=>{await pool.query('INSERT INTO saves VALUES($1,$2) ON CONFLICT DO NOTHING',[req.user.id,req.params.id]);res.json({saved:true})});
app.get('/api/posts/:id/comments',async(req,res)=>{const{rows}=await pool.query('SELECT c.*,u.username FROM comments c JOIN users u ON u.id=c.user_id WHERE post_id=$1 ORDER BY c.created_at',[req.params.id]);res.json(rows)});
app.post('/api/posts/:id/comments',auth,async(req,res)=>{const{rows}=await pool.query('INSERT INTO comments(user_id,post_id,body) VALUES($1,$2,$3) RETURNING *',[req.user.id,req.params.id,req.body.body]);res.status(201).json(rows[0])});
app.post('/api/users/:id/follow',auth,async(req,res)=>{await pool.query('INSERT INTO follows VALUES($1,$2) ON CONFLICT DO NOTHING',[req.user.id,req.params.id]);res.json({following:true})});
app.delete('/api/users/:id/follow',auth,async(req,res)=>{await pool.query('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2',[req.user.id,req.params.id]);res.json({following:false})});

app.patch('/api/posts/:id',auth,async(req,res)=>{const{rows}=await pool.query('UPDATE posts SET caption=$3 WHERE id=$1 AND user_id=$2 RETURNING *',[req.params.id,req.user.id,req.body.caption||'']);res.json(rows[0]||{})});
app.delete('/api/posts/:id',auth,async(req,res)=>{await pool.query('DELETE FROM posts WHERE id=$1 AND user_id=$2',[req.params.id,req.user.id]);res.json({deleted:true})});
app.get('/api/search',async(req,res)=>{const q='%'+(req.query.q||'')+'%';const{rows}=await pool.query('SELECT id,username,display_name,avatar_url FROM users WHERE username ILIKE $1 OR display_name ILIKE $1 LIMIT 30',[q]);res.json(rows)});
app.get('/api/notifications',auth,async(req,res)=>{const{rows}=await pool.query('SELECT n.*,u.username actor FROM notifications n JOIN users u ON u.id=n.actor_id WHERE n.user_id=$1 ORDER BY n.created_at DESC LIMIT 50',[req.user.id]);res.json(rows)});
app.patch('/api/me/settings',auth,async(req,res)=>{const{rows}=await pool.query('UPDATE users SET is_private=COALESCE($2,is_private) WHERE id=$1 RETURNING *',[req.user.id,req.body.is_private]);res.json(pub(rows[0]))});
app.get('/api/stories',async(req,res)=>{const{rows}=await pool.query("SELECT s.*,u.username FROM stories s JOIN users u ON u.id=s.user_id WHERE s.created_at>now()-interval '24 hours' ORDER BY s.created_at DESC");res.json(rows)});
app.post('/api/stories',auth,upload.single('media'),async(req,res)=>{const id='s'+Date.now();const{rows}=await pool.query('INSERT INTO stories(id,user_id,media_path) VALUES($1,$2,$3) RETURNING *',[id,req.user.id,req.file?'/media/'+req.file.filename:null]);res.status(201).json(rows[0])});
app.get('/api/messages',auth,async(req,res)=>{const{rows}=await pool.query('SELECT m.*,u.username FROM messages m JOIN users u ON u.id=m.from_id WHERE m.from_id=$1 OR m.to_id=$1 ORDER BY m.created_at DESC LIMIT 100',[req.user.id]);res.json(rows)});
app.post('/api/messages',auth,async(req,res)=>{const id='m'+Date.now();const{rows}=await pool.query('INSERT INTO messages(id,from_id,to_id,body) VALUES($1,$2,$3,$4) RETURNING *',[id,req.user.id,req.body.to_id,req.body.body]);res.status(201).json(rows[0])});
app.listen(process.env.PORT||3000,()=>console.log('Wisal backend on',process.env.PORT||3000));
