# سوشيا SOCIA — الخادم والواجهة

خادم Node.js + Express + PostgreSQL مع واجهة صفحة واحدة بهوية سوشيا: `public/index.html` (الهيكل) + `public/styles.css` (نظام التصميم: أسود فاخر، بنفسجي مضيء، لمسات ذهبية) + `public/i18n.js` (عربي RTL / إنجليزي LTR) + `public/app.js` (المنطق المرتبط بالـAPI الحقيقية). الكود وقاعدة البيانات والملفات ملك لك.

## الواجهة الجديدة (فرع `develop`)

- **الملفات:** `public/index.html`, `public/styles.css`, `public/i18n.js`, `public/app.js`, `public/logo.svg`, `public/icon.svg`, `public/manifest.webmanifest`, `public/sw.js` (كاش `socia-v2`). لا تحتاج بناءً ولا تبعيات إضافية، وتعمل مع CSP الحالية ومن نفس الأصل.
- **اللغة والاتجاه:** العربية افتراضيًا (RTL) والإنجليزية (LTR) بتبديل فوري من زر اللغة في شاشة الترحيب/الدخول أو من الإعدادات، ويُحفظ الاختيار محليًا.
- **الشريط التعريفي:** «Syrian | Al-Hasakah 🇸🇾» أسفل شعار SOCIA في شاشتَي الترحيب وتسجيل الدخول فقط.
- **الشاشات:** الترحيب، الدخول/التسجيل، الرئيسية (قصص + خلاصة)، الاستكشاف، الريلز، المجتمعات (وسوم من محتوى حقيقي؛ المجموعات تظهر كغير مفعّلة)، الملف الشخصي (منشورات/ريلز/محفوظات)، الإشعارات، الرسائل والدردشة، إنشاء منشور/قصة، المشاركة، الإعدادات والخصوصية.
- **سلوك متوقع مرتبط بالخادم الحالي:** المجموعات الجماعية ومكالمات الفيديو واستعادة كلمة المرور غير مفعّلة في الخادم، فتظهر كحالة صريحة (ومعاينة الكاميرا محلية فقط). لا توجد بيانات وهمية.
- **أصول PWA:** الشعار والأيقونة بصيغة SVG؛ إن رغبت بأيقونات PNG قياسية للمتاجر يمكن توليدها لاحقًا دون تغيير الكود.
- **فحص الواجهة محليًا:** شغّل الخادم ثم افتح `/` (أو `http://127.0.0.1:PORT`) وتحقق من الشاشات والتفاعلات. لقطات الفحص محفوظة في `artifacts/redesign-*.png` (غير متتبعة في Git).

> **الاسم:** المنصة كانت تُعرف سابقًا باسم **وصال (WISAL)**، والاسم المعتمد الآن هو **سوشيا (SOCIA)**. بقيت معرّفات الإنتاج والبنية التحتية كما هي حفاظًا على البيانات وعدم إنشاء موارد جديدة: رابط Render الحالي (`wisal-fresh.onrender.com`)، أسماء الموارد في `render.yaml` (`wisal-api` و`wisal-db`)، وحساب المؤسس (`wasal01`). جلسات المستخدمين الحالية في المتصفح تُرحَّل تلقائيًا إلى مفاتيح التخزين الجديدة دون تسجيل خروج.

- الإنتاج الحالي: https://wisal-fresh.onrender.com (فرع `main`، Render)
- التطوير: فرع `develop`

## المتطلبات

- Node.js 20 أو أحدث
- PostgreSQL 14 أو أحدث (الإنتاج يستخدم PostgreSQL المُدار على Render)

## التشغيل المحلي

1. أنشئ قاعدة بيانات فارغة، ثم:
   ```bash
   npm install
   cp .env.example .env   # ثم املأ DATABASE_URL و JWT_SECRET
   ```
2. (اختياري) إنشاء حساب المؤسس والريلز الأصلية:
   ```bash
   FOUNDER_PASSWORD='كلمة-مرور-قوية' npm run seed
   ```
   `seed` لا يغيّر كلمة مرور حساب موجود؛ `FOUNDER_PASSWORD` تُستخدم فقط عند إنشاء الحساب أول مرة.
3. التشغيل:
   ```bash
   npm start        # أو npm run dev للتطوير مع إعادة تحميل تلقائية
   ```
4. افتح `http://localhost:3000` والفحص الصحي `http://localhost:3000/health`.

### Docker

```bash
docker build -t socia-api .
docker run --env-file .env -p 3000:3000 socia-api
```

## متغيرات البيئة

| المتغير | الوصف | الافتراضي |
| --- | --- | --- |
| `DATABASE_URL` | رابط PostgreSQL (إلزامي) | — |
| `JWT_SECRET` | مفتاح توقيع الجلسات؛ إلزامي وقوي في الإنتاج | قيمة تطويرية مرفوضة في الإنتاج |
| `NODE_ENV` | `production` يفعّل HSTS ويفرض `JWT_SECRET` | `development` |
| `PORT` | منفذ الخادم | `3000` |
| `TRUST_PROXY` | عدد البروكسيات العكسية (Render = 1) | `1` |
| `APP_ORIGINS` | نطاقات إضافية مسموحة لـCORS مفصولة بفواصل | فارغ (الأصل نفسه فقط) |
| `FOUNDER_PASSWORD` | كلمة مرور المؤسس عند أول إنشاء فقط | — |
| `STORAGE_DRIVER` | `db` \| `s3` \| `local` | `db` عند وجود `DATABASE_URL` |
| `MAX_UPLOAD_MB` | أقصى حجم للملف المرفوع | `200` |
| `UPLOAD_DIR` | مجلد محلي (تطوير/ترحيل فقط) | `uploads` |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` | إعدادات المخزن عند `STORAGE_DRIVER=s3` | — |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | مفاتيح المخزن | — |
| `S3_FORCE_PATH_STYLE` | `true` لبعض المخزنين المتوافقين مع S3 | `false` |
| `RATE_LIMIT_API` | حد الطلبات العامة لكل 5 دقائق | `600` |
| `RATE_LIMIT_LOGIN` / `RATE_LIMIT_REGISTER` | حد المحاولات الفاشلة في نافذة المصادقة | `10` |
| `RATE_LIMIT_AUTH_WINDOW_MS` | نافذة مصادقة الدخول (مللي ثانية) | `900000` |
| `RATE_LIMIT_WRITE` | حد عمليات الكتابة في الدقيقة | `60` |
| `JWT_EXPIRES_IN` | مدة صلاحية الجلسة | `30d` |

## تخزين الوسائط

الوسائط المرفوعة تُحفظ في المخزن الدائم ولا تعتمد على قرص الحاوية المؤقت:

- `db` (الافتراضي): جدول `media_files` في PostgreSQL الحالي — مجاني ولا يحتاج اشتراكًا.
- `s3`: Cloudflare R2 أو AWS S3 أو أي مخزن متوافق (اختياري).
- `local`: للتطوير فقط.

الروابط تبقى بصيغة `/media/<name>` دون تغيير. عند الإقلاع تُرحَّل أي ملفات في `uploads/` إلى المخزن الدائم. لترحيل يدوي وتقرير بالملفات المفقودة:

```bash
npm run migrate:media
```

## الاختبارات

تحتاج قاعدة بيانات اختبار منفصلة (سيتم تفريغ جداولها):

```bash
DATABASE_URL=postgres://USER@127.0.0.1:5432/socia_test npm test
```

أو مع تقرير JUnit:

```bash
DATABASE_URL=... node --test --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination=test-results/api.junit.xml test/api.test.js
```

تغطي الاختبارات: حذف مسار المؤسس، اشتراط كلمة المرور، الترويسات الأمنية وCORS، حدود المعدل، عدم تسريب الأخطاء، منع path traversal، رفض الملفات المزيفة، بقاء الوسائط بعد إعادة تشغيل الخادم، الإعجابات والتعليقات والمتابعات والحفظ والستوري والرسائل، وصلاحيات صاحب المنشور.

## الأمان

- كلمات المرور مشفرة بـ bcrypt، والجلسات JWT موقعة بـ HS256.
- لا يوجد أي مسار دخول خاص بالمؤسس.
- الأسرار في متغيرات البيئة فقط، و`.env` مستثنى من Git.
- ترويسات helmet + CSP، CORS محصور بالنطاقات المحددة، وحدود لمحاولات الدخول.
- رسائل الأخطاء مختصرة ولا تحتوي stack traces أو مسارات ملفات.

## API

- `POST /api/auth/register` · `POST /api/auth/login`
- `GET/PATCH /api/me` · `POST /api/me/avatar` · `GET /api/me/saves` · `PATCH /api/me/settings`
- `GET /api/users/:username` · `POST/DELETE /api/users/:id/follow` · `GET /api/search`
- `GET/POST /api/posts` · `PATCH/DELETE /api/posts/:id`
- `POST/DELETE /api/posts/:id/like` · `POST/DELETE /api/posts/:id/save` · `GET/POST /api/posts/:id/comments`
- `GET/POST /api/stories` · `POST /api/stories/:id/view`
- `GET /api/notifications`
- `GET /api/messages/threads` · `GET /api/messages?with=<id>` · `POST /api/messages`
- `GET /media/:file` · `GET /health`

انظر `CHANGELOG.md` لتفاصيل كل تغيير.
