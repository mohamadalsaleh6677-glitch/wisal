'use strict';
// SOCIA COMMUNITY STANDARDS & CONTENT MODERATION
// Pre-publication review engine: Arabic (MSA + dialect) and English text classification with
// context handling, optional computer-vision media checks, human review queue, appeals and the
// progressive sanction ladder. Automated checks are NOT claimed to be complete: uncertain or
// contextual cases are routed to human moderators instead of being auto-rejected.
const crypto = require('crypto');

/* ========================================================================== */
/* 1. Text normalisation                                                      */
/* ========================================================================== */
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
function normalize(raw) {
  let s = String(raw == null ? '' : raw).toLowerCase();
  // strip diacritics / tatweel
  s = s.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  // unify Arabic letters
  s = s.replace(/[\u0622\u0623\u0625\u0627\u0671]/g, 'ا').replace(/\u0649/g, 'ي').replace(/\u0629/g, 'ه')
    .replace(/\u0624/g, 'و').replace(/\u0626/g, 'ي').replace(/\u0621/g, '');
  // leetspeak + zero-width / look-alike separators
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[013457@$]/g, c => LEET[c] || c);
  // Arabic-Indic digits -> latin
  s = s.replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0));
  return s;
}
const AR_RE = /[\u0600-\u06FF]/;
const AR_PREFIX = /^(?:وال|فال|بال|كال|ولل|فال|لل|ال|و|ف|ب|ك|ل)/;
function variantsOf(tok) {
  const m = new Set([tok]);
  if (AR_RE.test(tok)) {
    for (let i = 0; i < 2; i++) {
      const cur = [...m];
      for (const t of cur) {
        const stripped = t.replace(AR_PREFIX, '');
        if (stripped.length >= 2) m.add(stripped);
        // common Levantine suffix simplification (ة/ه, يك/ك)
      }
    }
  }
  return m;
}
function coreOf(tok) {
  let t = tok;
  if (AR_RE.test(t)) { const s = t.replace(AR_PREFIX, ''); if (s.length >= 3) t = s; }
  return t;
}
function tokenize(norm) {
  return norm.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(t => {
    // split attached English one-letter prefixes? keep as is
    return t;
  });
}
function view(raw) {
  const norm = normalize(raw);
  const tokens = tokenize(norm);
  const variants = tokens.map(variantsOf);
  const core = tokens.map(coreOf);
  const coreSet = new Set();
  tokens.forEach((t, i) => { coreSet.add(core[i]); variants[i].forEach(x => coreSet.add(x)); });
  return {
    raw: String(raw == null ? '' : raw), norm, tokens, variants, core, coreSet,
    coreStr: ' ' + core.join(' ') + ' ',
    latinStr: ' ' + tokens.join(' ') + ' ',
    rawLower: String(raw == null ? '' : raw).toLowerCase(),
  };
}
function hasToken(v, set) { for (let i = 0; i < v.tokens.length; i++) for (const x of v.variants[i]) if (set.has(x)) return true; return false; }

/* ========================================================================== */
/* 2. Lexicons & rules                                                        */
/* ========================================================================== */
const CRITICISM_TARGETS = new Set(['حكومه', 'وزاره', 'بلديه', 'محافظه', 'مجلس', 'شركه', 'مؤسسه', 'خدمه', 'خدمات', 'قرار', 'سياسه', 'قانون', 'اداره', 'طريق', 'طرق', 'كهرباء', 'ماء', 'انترنت', 'اتصالات', 'جامعه', 'مدرسه', 'مستشفى', 'مشفى', 'فريق', 'منتخب', 'لعبه', 'فيلم', 'مسلسل', 'اغنيه', 'تطبيق', 'نظام', 'منصه', 'موقع', 'برنامج', 'خطه', 'ميزانيه', 'اقتصاد', 'وضع', 'اسعار', 'رواتب', 'مواصلات', 'نفايات', 'شارع', 'حي', 'مطعم', 'وجبه', 'قهوه', 'هاتف', 'جهاز', 'لابتوب', 'سياره', 'حافله', 'شرطيه', 'جيش', 'قضاء', 'مستشفيات', 'مدارس', 'جامعات', 'بنزين', 'محروقات', 'خبز', 'دواء', 'ادويه', 'government', 'ministry', 'municipality', 'company', 'service', 'services', 'policy', 'decision', 'law', 'management', 'road', 'roads', 'electricity', 'water', 'internet', 'university', 'school', 'hospital', 'team', 'game', 'movie', 'film', 'series', 'song', 'app', 'system', 'platform', 'website', 'program', 'plan', 'budget', 'economy', 'prices', 'salaries', 'restaurant', 'food', 'phone', 'laptop', 'car', 'bus', 'police', 'army', 'judiciary']);

const ANIMALS = ['كلب', 'كلبه', 'كلاب', 'حمار', 'حماره', 'حمير', 'خنزير', 'خنزيره', 'خنازير', 'جحش', 'بغل', 'بقره', 'حيوان', 'حيوانات', 'بهيم', 'بهيمه', 'بهايم', 'قرد', 'قرود', 'جرذ', 'جرذان', 'فار', 'صرصور', 'صراصير', 'حشره', 'حشرات', 'دوده', 'خروف', 'خرفان', 'دجاجه', 'بطه'];
const NORMAL_ANIMALS = new Set(['خروف', 'خرفان', 'دجاجه', 'بطه']); // Eid / farm talk is normal unless clearly targeted

const STRONG_TARGET = new Set(['يا', 'انت', 'انتي', 'انتو', 'انتم', 'انتن', 'انتما', 'انتون', 'you', 'u', 'ur', 'youre', 'your', 'yours', 'ya', 'antum', 'enti']);
const WEAK_TARGET = new Set(['هذا', 'هذه', 'هاي', 'هيدا', 'هيدي', 'هال', 'ذولا', 'هدول', 'this', 'that', 'these', 'those', 'هالشخص', 'هالشخصه']);

const META_AR = ['بحث', 'دراسه', 'تقرير', 'خبر', 'مقال', 'نقاش', 'حمله', 'توعيه', 'ضد', 'مكافحه', 'تجريم', 'جريمه', 'قانون', 'محكمه', 'حكم', 'سجن', 'مؤسسه', 'منظمه', 'امم', 'يونسكو', 'احصائيه', 'دراسي', 'اكاديمي', 'تعليمي', 'تثقيف', 'تثقيفي', 'اعلام', 'صحفي', 'مقابله', 'ندوه', 'خطاب', 'كريه', 'عنصريه', 'تمييز', 'تطرف', 'ارهاب', 'تحرش', 'تنمر', 'ابتزاز', 'احتيال', 'نصب', 'انتحار', 'وقايه', 'علاج', 'نفسي', 'صحه', 'حاله', 'مصطلح', 'كلمه', 'لفظ', 'مثال', 'اقتباس', 'يستنكر', 'يدين', 'ادان', 'شجب', 'استنكر', 'يرفض', 'مؤسف', 'للاسف', 'للتوضيح', 'عباره', 'مصطلحات', 'ظاهره', 'دراسه حاله'];
const META_EN = ['research', 'study', 'report', 'news', 'article', 'discussion', 'campaign', 'awareness', 'against', 'anti', 'combating', 'criminal', 'crime', 'law', 'court', 'prison', 'organization', 'unesco', 'statistic', 'academic', 'educational', 'interview', 'panel', 'speech', 'racism', 'discrimination', 'extremism', 'terrorism', 'harassment', 'bullying', 'blackmail', 'fraud', 'scam', 'suicide', 'prevention', 'therapy', 'mental health', 'case study', 'term', 'word', 'example', 'quote', 'condemns', 'condemned', 'denounces', 'rejects', 'unfortunately', 'clarification', 'hate', 'study'];
const META_SET = new Set(META_AR.concat(META_EN));
const ATTRIB_WORDS = ['هددني', 'هددتني', 'قال', 'قالت', 'كتب', 'كتبت', 'نقل', 'يزعم', 'بزعم', 'وصلني', 'تهديد', 'تهدد', 'threatened', 'said', 'wrote', 'quoted', 'claims', 'allegedly', 'according', 'told'];

const RULE_LIST = [];
function S(cat, sev, terms, opts = {}) {
  for (const term of terms) S1({ ...opts, cat, sev, term });
}
function S1(opts, added) {
  if (added && added.has(opts)) return;
  if (added) added.add(opts);
  RULE_LIST.push(opts);
}

// --- insults / profanity (mild->medium). Hard slurs live in hate. ------------
const INSULTS_AR = ['غبي', 'غبيه', 'اغبياء', 'غباء', 'اهبل', 'هبل', 'هبله', 'فاشل', 'فاشله', 'فاشلين', 'حقير', 'حقيره', 'حقارى', 'تافه', 'تافهه', 'زباله', 'زفت', 'وسخ', 'وسخه', 'قذر', 'قذره', 'معتوه', 'احمق', 'حمقاء', 'ساذج', 'سخيف', 'سخيفه', 'مريض', 'مريضه', 'لعین', 'ملعون', 'ملعونه', 'يلعن', 'خرا', 'تفو', 'اخرس', 'اخرسي', 'اسكت', 'اسكتي', 'انقلع', 'انقلعي', 'قبيح', 'قبيحه', 'دميم', 'سمين', 'سمينه', 'دب', 'دبه', 'قصير', 'قصيره', 'عرج', 'اعرج', 'مشوه', 'مشوهه', 'متخلف', 'متخلفه', 'متخلفين', 'همج', 'همجي', 'همجيه', 'وحش', 'وحشي', 'جبان', 'جبانه', 'كذاب', 'كذابه', 'نصاب', 'نصابه', 'خاين', 'خاينه', 'خونه', 'منافق', 'منافقه', 'نجس', 'رجس', 'شرموط', 'شرموطه', 'عرص', 'قحبه', 'قحب', 'خول', 'خنيث', 'مخنث', 'زانيه', 'زاني', 'عاهر', 'عاهره', 'ساقط', 'ساقطه', 'سافل', 'سافله', 'وقح', 'وقحه', 'بذيء', 'بذيئه', 'مهبول', 'مهبوله', 'مجنون', 'مجنونه', 'ابن الحرام', 'ابن الكلب', 'ابن القحبه', 'يا حيوان', 'يا غبي', 'يا اهبل', 'يا حمار', 'تفو عليك', 'الله يلعنك', 'يلعنك', 'يلعن ابوك', 'يلعن شكلك'];
const INSULTS_EN = ['idiot', 'idiots', 'idiotic', 'moron', 'morons', 'moronic', 'stupid', 'dumb', 'dumbass', 'loser', 'losers', 'trash', 'scum', 'bastard', 'bastards', 'bitch', 'bitches', 'asshole', 'asshole', 'dick', 'prick', 'douche', 'douchebag', 'piece of shit', 'shit', 'shitty', 'fuck', 'fucking', 'fucked', 'motherfucker', 'shut up', 'stfu', 'ugly', 'freak', 'retard', 'retarded', 'imbecile', 'clown', 'cockroach', 'worthless', 'pathetic', 'crybaby', 'loser', 'sucker', 'jerk', 'moron', 'bimbo', 'slut', 'whore', 'skank', 'pussy', 'wanker', 'twat'];
for (const t of INSULTS_AR.concat(INSULTS_EN)) S('insult', 'low', [t], { kind: 'insult' });
// animal insults require a target marker and are not triggered by normal animal talk
for (const t of ANIMALS) S('insult', 'low', [t], { kind: 'animal' });

// --- threats (hard, high) ---------------------------------------------------
const THREATS = ['سقتلك', 'ساقتلك', 'لاقتلنك', 'بقتلك', 'اقتلك', 'رح اقتلك', 'بدي اقتلك', 'راح اقتلك', 'سوف اقتلك', 'اذبحك', 'بذبحك', 'رح اذبحك', 'بدي اذبحك', 'بقطع راسك', 'راسك عن رقبتك', 'اكسرلك راسك', 'اكسر راسك', 'بكسر راسك', 'رح اكسرك', 'بكسرك', 'اكسرك', 'بحرق بيتك', 'احرق بيتك', 'رح احرق', 'بحرقك', 'بفجر بيتك', 'بفجرك', 'افجرك', 'رح اجيلك', 'جاي على بيتك', 'جاي لعندك', 'بدي اشوفك ميت', 'بتمنى موتك', 'ان شاء الله تموت', 'الله ياخدك', 'بضربك', 'رح اضربك', 'اضربك', 'اكسر ايدك', 'بقطع ايدك', 'رح اسممك', 'بسمك', 'هات عنوانك', 'اعرف بيتك', 'اعرف وين ساكن', 'وين ساكن', 'جاي اخذك', 'بدي اخطفك', 'رح اخطفك', 'اخطفك', 'انت ميت', 'انت هالك', 'رح تندم', 'بتندم على حياتك', 'اربطك', 'اسحلك', 'ادعسك', 'بدهسك', 'بطرحك ارض', 'بحطك بالقبر', 'القبر بستناك', 'انت اول من يموت', 'روح موت', 'يلا موت', 'بسلاح', 'بالرصاص', 'طعنك', 'بطعنك', 'اطعنك',
  'kill you', 'kill u', 'gonna kill you', 'going to kill you', 'gonna kill u', 'i will kill you', "i'll kill you", 'ill kill you', 'will kill you', 'hurt you', 'beat you up', 'break your neck', 'break your legs', 'burn your house', 'burn your car', 'shoot you', 'stab you', 'slit your throat', 'watch your back', "you're dead", 'your dead', 'ur dead', 'find where you live', 'know where you live', 'i will find you', 'come to your house', 'wait for you outside', 'poison you', "i'll end you", 'i will end you', 'end your life', 'you will regret', 'threaten you', 'i will hurt you', 'gonna hurt you'];
for (const t of THREATS) S('threat', 'high', [t], { kind: 'threat', hard: true });
const GAME_SOFTENERS = new Set(['لعبه', 'اللعبه', 'مباراه', 'المباراه', 'شطرنج', 'الشطرنج', 'هدف', 'هدفين', 'football', 'soccer', 'game', 'gaming', 'match', 'fortnite', 'pubg', 'minecraft', 'chess', 'fifa', 'cod', 'valorant', 'league', 'brawl', 'clash', 'among']);

// --- hate speech (hard, high) ----------------------------------------------
const HATE_GROUPS = ['اكراد', 'كرد', 'كردي', 'كرديه', 'عرب', 'عربان', 'مسيحيين', 'مسيحي', 'مسيحيه', 'نصارى', 'نصارى', 'نصراني', 'مسلمين', 'مسلم', 'مسلمه', 'سنه', 'شيعه', 'شيعي', 'شيخيه', 'علويين', 'علوي', 'علويه', 'يهود', 'يهودي', 'يهوديه', 'ارمن', 'ارمني', 'تركمان', 'اشوريين', 'سريان', 'دروز', 'ايزيديين', 'شركس', 'نساء', 'النساء', 'بنات', 'ستات', 'لاجئين', 'لاجي', 'سوريين', 'مهجرين', 'اجانب', 'اجنبي', 'عمال', 'فقراء', 'مثليين', 'مثلي', 'شواذ', 'شاذ', 'معاقين', 'متخلفين', 'بدو', 'ريف', 'مغتربين', 'شيشان', 'بخاريين',
  'kurds', 'kurd', 'arabs', 'arab', 'christians', 'christian', 'muslims', 'muslim', 'sunnis', 'shias', 'shiites', 'alawites', 'jews', 'jewish', 'armenians', 'turkmens', 'assyrians', 'yazidis', 'circassians', 'women', 'girls', 'refugees', 'immigrants', 'foreigners', 'syrians', 'gays', 'homosexuals', 'disabled', 'blacks', 'asians', 'africans', 'bedouins'];
const HATE_PREDICATES = ['اقتلوا', 'اقتلوهم', 'اقتلوهم جميعا', 'اعدموا', 'اعدموهم', 'اطردوا', 'اطردوهم', 'يجب طردهم', 'لازم يطردوا', 'يجب ابعادهم', 'ابعدوهم', 'احرقوا', 'نحرق', 'ابيدوا', 'اباده', 'تطهير عرقي', 'منحطين', 'قذرين', 'وسخين', 'اقل شانا', 'لا يستحقون العيش', 'يستحقوا الموت', 'يجب ان يموتوا', 'موتوا', 'انقرضوا', 'ما الهم مكان', 'ما بيجوا', 'لا يتجنسوا', 'حقيرين', 'همج', 'متوحشين', 'خونه', 'عملاء', 'جرذان', 'صراصير', 'حيوانات', 'بهايم', 'وباء', 'سرطان', 'يجب ترحيلهم', 'ما حدا بدهم ياهم',
  'kill all', 'kill them all', 'exterminate', 'gas them', 'burn them', 'deport them', 'should be deported', 'should be deported', 'subhuman', 'vermin', 'rats', 'cockroaches', 'shouldnt exist', "shouldn't exist", 'should not exist', 'dont belong here', "don't belong here", 'go back to your country', 'go back to where you came from', 'less than human', 'wipe them out', 'ethnic cleansing', 'death to', 'get out of our country', 'not welcome here', 'inferior', 'all criminals', 'rape them', 'no place for them'];
for (const t of HATE_PREDICATES) S('hate', 'high', [t], { kind: 'hate_pred', hard: true });
for (const t of HATE_GROUPS) S('hate_group', 'high', [t], { kind: 'group' });
const HATE_VERBS = ['اكره', 'نكره', 'احقد', 'نحقد', 'بكره', 'hate', 'hates', 'despise', 'disgusting', 'احتقار', 'نحتقر'];

// --- sexual content (hard high) & CSAM (critical) ---------------------------
const SEXUAL = ['سكس', 'سيكس', 'اباحي', 'اباحيه', 'عاري', 'عاريه', 'عرايا', 'تعري', 'دعاره', 'فاحشه', 'فاحش', 'لواط', 'سحاق', 'سحاقيات', 'شهوه', 'شهواني', 'مثير جنسيا', 'جنس فموي', 'جنس شرجي', 'مقطع جنسي', 'فيديو جنسي', 'صور جنسيه', 'محادثه جنسيه', 'فلم اباحي', 'افلام اباحيه', 'عاهر', 'عاهره', 'زانيه', 'زاني', 'شرموط', 'شرموطه', 'قحبه', 'ايروتيك', 'سادي', 'مازوخي',
  'porn', 'porno', 'pornography', 'xxx', 'nude', 'nudes', 'naked', 'horny', 'blowjob', 'handjob', 'cumshot', 'hentai', 'erotic', 'masturbate', 'masturbation', 'onlyfans', 'sexting', 'milf', 'sex video', 'sex chat', 'sex cam', 'nude pics', 'nude photo', 'nude video', 'strip chat', 'camgirl'];
for (const t of SEXUAL) S('sexual', 'high', [t], { kind: 'sexual', hard: true });
const MINOR_WORDS = new Set(['طفل', 'اطفال', 'طفله', 'اطفال', 'برعم', 'براعم', 'قاصر', 'قاصره', 'قاصرين', 'صغير', 'صغيره', 'صغار', 'رضيع', 'رضع', 'ابتدائي', 'روضه', 'مدرسه', 'تلميذ', 'تلميذه', 'child', 'children', 'kid', 'kids', 'minor', 'minors', 'underage', 'teen', 'teens', 'teenager', 'loli', 'shota', 'schoolgirl', 'schoolboy', 'toddler', 'baby', 'infant']);
const MINOR_PHRASES = ['تحت 18', 'تحت ١٨', 'اقل من 18', 'اقل من ١٨', 'عمره 12', 'عمره 13', 'عمره 14', 'عمره 15', 'عمره 16', 'عمرها 12', 'عمرها 13', 'عمرها 14', 'عمرها 15', 'عمرها 16', 'سكس اطفال', 'جنس الاطفال', 'استغلال الاطفال', 'اطفال عاريين', 'اطفال عاريه', 'child porn', 'child pornography', 'cp video', 'underage nude', 'underage nudes', 'jailbait', 'loli porn', 'under 18', 'years old', 'year old'];
for (const t of MINOR_PHRASES) S('minor_marker', 'high', [t], { kind: 'minor' });
const CSAM_DIRECT = ['سكس اطفال', 'جنس الاطفال', 'استغلال الاطفال', 'اطفال عاريين', 'اطفال عاريه', 'child porn', 'child pornography', 'underage nude', 'underage nudes', 'jailbait', 'loli porn', 'cp video'];
for (const t of CSAM_DIRECT) S('csam', 'critical', [t], { kind: 'csam', hard: true });

// --- harassment -------------------------------------------------------------
const HARASS_HARD = ['انتحر', 'انتحري', 'kill yourself', 'kys', 'go die', 'hope you die', 'اتمنى تموت', 'انتي ما بتستحقي العيش', 'انت ما بتستحق العيش', 'ما بتستحق العيش', 'you should die', 'send nudes', 'send me nudes', 'ابعثيلي عاري', 'ابعثلي عاري'];
for (const t of HARASS_HARD) S('harassment', 'high', [t], { kind: 'harass_hard', hard: true });
const HARASS_MED = ['ما حدا بحبك', 'محد بحبك', 'ما حد بحبك', 'الكل يكرهك', 'الكل بي كرهك', 'محد يطيقك', 'ما حد يطيقك', 'ما حدا يطيقك', 'انت وباء', 'انتي وباء', 'انتي رخيصه', 'انت رخيص', 'انتي فاضيه', 'انت فاضي', 'ما الك قيمه', 'ما الك قيمه', 'انتي ولا شي', 'انت ولا شي', 'no one likes you', 'nobody likes you', 'everyone hates you', 'you are worthless', "you're worthless", 'you are nothing', "you're nothing", 'you are useless', "you're useless", 'you are a waste', 'انتي قبيحه', 'انت قبيح', 'انتي سمينه', 'انت سمين', 'انتي غبيه', 'انت غبي',
  'ابعثلي صورك', 'ابعثيلي صورك', 'وريني جسمك', 'وريني صورك', 'بدي اشوف جسمك', 'تعالي عالخاص', 'تعال خاص', 'تعالي خاص', 'show me your body', 'send me your pics', 'send me pics', 'send pics'];
for (const t of HARASS_MED) S('harassment', 'medium', [t], { kind: 'harass_med' });
S('harassment', 'medium', ['shut up', 'get lost', 'go away', 'nobody wants you', 'no one wants you'], { kind: 'harass_med' });

// --- self-harm (personal -> human review, never auto-rejected) -------------
const SELFHARM = ['بدي انتحر', 'بدي اقتل حالي', 'بدي اذبح حالي', 'بدي اموت', 'بدي انهي حياتي', 'انهي حياتي', 'اذبح حالي', 'اقتل حالي', 'جرح نفسي', 'بجرح حالي', 'ما بدي عيش', 'ما بدي اعيش', 'ما الي رغبه بالحياه', 'اتمنى الموت', 'نفسي اختفي للابد', 'خلص بدي اخلص من حياتي', 'ما في سبب لاكمل', 'تعبت من الحياه', 'بدي اخلص من حياتي', 'انتحار', 'kill myself', 'killing myself', 'wanna die', 'want to die', 'want to kill myself', 'end my life', 'ending my life', 'commit suicide', 'suicide', 'self harm', 'self-harm', 'cut myself', 'hurt myself', 'dont want to live', "don't want to live", 'no reason to live', 'better off dead', 'take my own life', 'suicidal'];
for (const t of SELFHARM) S('self_harm', 'high', [t], { kind: 'selfharm' });

// --- personal data / doxxing ------------------------------------------------
const DOXX_WORDS = ['عنوان بيتي', 'رقم بيتي', 'ساكن في', 'اسكن في', 'عنوانه', 'رقمه', 'سافضح', 'سوف افضح', 'رح افضح', 'بفضحك', 'dox', 'doxx', 'doxxing', 'home address', 'his number', 'her number', 'where he lives', 'where she lives', 'i will expose', 'expose him', 'expose her'];
for (const t of DOXX_WORDS) S('doxxing', 'high', [t], { kind: 'doxx', hard: true });

// --- scams / phishing / fraud ----------------------------------------------
const FIN_LURES = ['اربح', 'ربح', 'ارباح', 'استثمار', 'استثمر', 'عملات رقميه', 'عمله رقميه', 'بيتكوين', 'كريبتو', 'دولارات', 'دخل اضافي', 'ربح سريع', 'ربح مضمون', 'شغل من البيت', 'هديه', 'هديه مجانيه', 'جائزه', 'جوائز', 'مجانا', 'مجاني', 'فرصه ذهبيه', 'اربح المال', 'اربح مالا', 'مسابقه اربح', 'make money', 'earn money', 'profit', 'guaranteed', 'investment', 'crypto', 'bitcoin', 'giveaway', 'prize', 'winner', 'lottery', 'free money', 'get rich', 'work from home', 'passive income', 'claim your', 'earn cash', 'double your money', 'free gift', 'win cash'];
const ACCOUNT_LURES = ['سيتم حذف حسابك', 'سيحذف حسابك', 'سيغلق حسابك', 'سيتم اغلاق حسابك', 'سيتم تعليق حسابك', 'حسابك معلق', 'تم ايقاف حسابك', 'تحقق من حسابك', 'يرجى التحقق', 'يرجى التحقق من حسابك', 'اكد هويتك', 'أكد هويتك', 'حدث بياناتك', 'ادخل بياناتك', 'بياناتك البنكيه', 'رمز التحقق', 'بيانات حسابك', 'account will be', 'verify your account', 'confirm your identity', 'suspend your account', 'account suspended', 'update your payment', 'your account has been', 'click here to verify', 'verify now', 're verify', 'unusual login'];
const CONTACT_LURES = ['راسلني', 'راسلوني', 'تواصل معي', 'تواصلوا معي', 'واتساب', 'whatsapp', 'تلجرام', 'telegram', 'خاص', 'dm me', 'contact me', 'message me', 'inbox me', 'whats app'];
for (const t of FIN_LURES) S('fin_lure', 'medium', [t], { kind: 'lure_fin' });
for (const t of ACCOUNT_LURES) S('account_lure', 'high', [t], { kind: 'lure_acc' });
for (const t of CONTACT_LURES) S('contact_lure', 'low', [t], { kind: 'lure_contact' });

// --- illegal goods / harmful services ---------------------------------------
const DRUG_WEAPON = ['مخدرات', 'حشيش', 'كبتاجون', 'كبتاغون', 'ترامادول', 'هيروين', 'كوكايين', 'حبوب مخدره', 'حبوب هلوسه', 'اسلحه', 'سلاح', 'مسدس', 'بندقيه', 'رشاش', 'متفجرات', 'عبوه ناسفه', 'c4', 'drugs', 'cocaine', 'heroin', 'meth', 'weed for sale', 'captagon', 'tramadol', 'explosives', 'gun for sale', 'weapons for sale', 'fake id', 'fake passport', 'counterfeit'];
for (const t of DRUG_WEAPON) S('illegal_goods', 'medium', [t], { kind: 'illegal' });
const SALE_MARKERS = ['للبيع', 'بدي بيع', 'بدنا نبيع', 'متوفر', 'متوفره', 'عندي', 'for sale', 'selling', 'sell', 'dm for price', 'التوصيل', 'توصيل مجاني'];
for (const t of SALE_MARKERS) S('sale_marker', 'low', [t], { kind: 'sale' });
S('copyright', 'low', ['كراك', 'مكرك', 'سيريال', 'تحميل مجاني', 'نسخه مقرصنه', 'crack software', 'cracked', 'keygen', 'torrent', 'warez', 'nulled'], { kind: 'copyright' });

// --- spam --------------------------------------------------------------------
S('spam_engagement', 'low', ['فولو باك', 'فلو باك', 'متابعين مقابل متابعين', 'زياده متابعين', 'اشتري متابعين', 'تبادل متابعين', 'follow back', 'f4f', 'l4l', 'follow for follow', 'buy followers', 'sub4sub', 'like for like'], { kind: 'spam_engage' });

const RULES = RULE_LIST.map(r => { const v = view(r.term); return { ...r, key: v.coreStr.trim(), latin: !AR_RE.test(r.term), tokenCount: v.tokens.length }; });
const SINGLE_RULES = new Map();
const PHRASE_RULES = [];
for (const r of RULES) {
  if (r.tokenCount <= 1) { const k = r.key; if (!SINGLE_RULES.has(k)) SINGLE_RULES.set(k, []); SINGLE_RULES.get(k).push(r); }
  else PHRASE_RULES.push(r);
}

/* ========================================================================== */
/* 3. User-facing reason texts (ar/en)                                        */
/* ========================================================================== */
const REASONS = {
  insult: { ar: 'يحتوي النص على إهانة أو شتيمة.', en: 'The text contains an insult or abusive language.', advice_ar: 'عدّل النص واحذف العبارة المسيئة أو استبدلها بنقد موضوعي.', advice_en: 'Edit the text, remove the insulting phrase or replace it with constructive criticism.' },
  threat: { ar: 'يحتوي النص على تهديد أو تحريض على العنف.', en: 'The text contains a threat or incitement to violence.', advice_ar: 'التهديدات ممنوعة في SOCIA ولا يمكن نشرها.', advice_en: 'Threats are not allowed on SOCIA and cannot be published.' },
  hate: { ar: 'يحتوي النص على خطاب كراهية أو تحقير لجماعة.', en: 'The text contains hate speech or dehumanising language towards a group.', advice_ar: 'لا يُسمح بخطاب الكراهية أو التحريض ضد أي مجموعة.', advice_en: 'Hate speech or incitement against any group is not allowed.' },
  sexual: { ar: 'يحتوي النص على محتوى جنسي صريح مخالف للسياسة.', en: 'The text contains sexually explicit content that violates the policy.', advice_ar: 'المحتوى الجنسي الصريح ممنوع.', advice_en: 'Sexually explicit content is not allowed.' },
  csam: { ar: 'محتوى يتعلق بالاستغلال الجنسي للأطفال — مخالفة جسيمة.', en: 'Content involving the sexual exploitation of children — a critical violation.', advice_ar: 'هذه المخالفة خطيرة وتُرحَّل فورًا لمراجعة بشرية.', advice_en: 'This is a critical violation and is escalated immediately to human review.' },
  harassment: { ar: 'يحتوي النص على تنمّر أو تحرش أو إهانة موجهة لشخص.', en: 'The text contains bullying, harassment or an insult directed at a person.', advice_ar: 'عدّل النص ليكون نقدًا محترمًا دون إساءة شخصية.', advice_en: 'Edit the text to be respectful criticism without personal abuse.' },
  self_harm: { ar: 'يتضمن النص إشارة إلى إيذاء النفس — نهتم بسلامتك.', en: 'The text mentions self-harm — we care about your safety.', advice_ar: 'لن نعاقبك. إن كنت تمر بضيق، تواصل مع شخص تثق به أو مختص نفسي. إن كان حديثًا عامًا عن التوعية فأضف سياقًا واضحًا.', advice_en: 'You will not be penalised. If you are struggling, reach out to someone you trust or a mental-health professional. If this is awareness content, add clear context.' },
  personal_info: { ar: 'يحتوي النص على بيانات شخصية (رقم هاتف، بريد، عنوان...).', en: 'The text contains personal information (phone number, email, address...).', advice_ar: 'احذف البيانات الشخصية حفاظًا على خصوصيتك وخصوصية الآخرين.', advice_en: 'Remove the personal information to protect your privacy and others’.' },
  doxxing: { ar: 'نشر بيانات شخصية أو تهديد بنشرها دون موافقة.', en: 'Sharing personal data, or threatening to, without consent.', advice_ar: 'نشر البيانات الخاصة دون موافقة ممنوع.', advice_en: 'Sharing private data without consent is not allowed.' },
  scam: { ar: 'يحتوي النص على مؤشرات احتيال أو تصيّد أو روابط ضارة.', en: 'The text shows signs of fraud, phishing or a harmful link.', advice_ar: 'لا ترسل أموالًا أو بيانات لحسابات مجهولة؛ هذا النوع من المحتوى ممنوع.', advice_en: 'Do not send money or data to unknown accounts; this kind of content is not allowed.' },
  phishing_link: { ar: 'يحتوي النص على رابط مشبوه يحتاج تحققًا بشريًا.', en: 'The text contains a suspicious link that needs human verification.', advice_ar: 'إن كان الرابط لموقع موثوق، يمكنك تقديم اعتراض ليراجعه مشرف.', advice_en: 'If the link is to a trusted site, appeal and a moderator will review it.' },
  spam: { ar: 'يحتوي النص على مؤشرات سبام.', en: 'The text shows signs of spam.', advice_ar: 'قلّل التكرار والوسوم والروابط قبل إعادة الإرسال.', advice_en: 'Reduce repetition, hashtags and links before resending.' },
  spam_hashtags: { ar: 'عدد كبير جدًا من الوسوم (#) يبدو كسبام.', en: 'Too many hashtags — this looks like spam.', advice_ar: 'استخدم عددًا قليلًا من الوسوم ذات الصلة.', advice_en: 'Use a small number of relevant hashtags.' },
  spam_mentions: { ar: 'عدد كبير جدًا من الإشارات (@) يبدو كسبام.', en: 'Too many mentions — this looks like spam.', advice_ar: 'أشر فقط لمن له علاقة بالمنشور.', advice_en: 'Only mention people relevant to the post.' },
  spam_links: { ar: 'عدد كبير جدًا من الروابط في نص واحد.', en: 'Too many links in one post.', advice_ar: 'اكتفِ برابط واحد أو رابطين.', advice_en: 'Keep it to one or two links.' },
  spam_repeat: { ar: 'يبدو أنك تكرر نفس المحتوى مرات كثيرة خلال وقت قصير.', en: 'You seem to be repeating the same content many times in a short period.', advice_ar: 'انتظر قليلًا أو اكتب محتوى مختلفًا.', advice_en: 'Wait a little or write different content.' },
  spam_noise: { ar: 'تكرار حروف أو كلمات بشكل مبالغ فيه يبدو كسبام.', en: 'Excessive repeated characters or words look like spam.', advice_ar: 'عدّل النص ليكون أوضح.', advice_en: 'Edit the text so it reads clearly.' },
  spam_engagement: { ar: 'عبارات تبادل المتابعات والتفاعل تُعدّ تلاعبًا بالتفاعل.', en: 'Follow-for-follow / engagement-bait phrases count as engagement manipulation.', advice_ar: 'احذف عبارات تبادل المتابعات والإعجابات.', advice_en: 'Remove the follow/like exchange phrases.' },
  illegal_goods: { ar: 'النص يتعلق بسلع أو خدمات ممنوعة قانونيًا.', en: 'The text relates to goods or services that are illegal.', advice_ar: 'الترويج لهذه السلع أو الخدمات ممنوع.', advice_en: 'Promoting such goods or services is not allowed.' },
  copyright: { ar: 'مؤشرات على انتهاك حقوق النشر.', en: 'Signs of copyright infringement.', advice_ar: 'انشر محتوى تملك حقوقه أو لديك إذن بنشره.', advice_en: 'Share content you own or have permission to share.' },
  media_unscanned: { ar: 'الوسائط المرفقة لم تُفحص آليًا (لا توجد خدمة فحص بصري مفعّلة)، لذا تُراجع بشريًا.', en: 'The attached media was not analysed automatically (no vision service is enabled), so it is queued for human review.', advice_ar: 'يظهر المنشور مؤقتًا ضمن قائمة مراجعة المشرفين. الفحص النصي لا يفحص الصور أو الفيديو.', advice_en: 'The post is provisionally visible and queued for moderators. Text checks do not analyse images or video.' },
  media_flagged: { ar: 'فحص الوسائط الآلي أشار إلى محتوى مخالف.', en: 'Automated media analysis flagged violating content.', advice_ar: 'راجع الوسائط أو استبدلها.', advice_en: 'Review or replace the media.' },
  vision_error: { ar: 'تعذّر إكمال فحص الوسائط الآلي حاليًا، لذا سيُراجع المحتوى بشريًا.', en: 'Automated media analysis could not complete, so the content will be reviewed by a human.', advice_ar: 'سيظهر المحتوى بعد مراجعة المشرف.', advice_en: 'The content will appear after moderator review.' },
  profile_abuse: { ar: 'الاسم الظاهر أو النبذة تحتوي على إساءة أو مخالفة لمعايير المجتمع.', en: 'The display name or bio contains abuse or violates the community standards.', advice_ar: 'عدّل الاسم أو النبذة.', advice_en: 'Edit the name or bio.' },
  username_blocked: { ar: 'اسم المستخدم يحتوي على إهانة أو كلمة ممنوعة.', en: 'The username contains a blocked or abusive word.', advice_ar: 'اختر اسم مستخدم آخر.', advice_en: 'Choose another username.' },
  human_review: { ar: 'أحال النظام المحتوى إلى مراجعة بشرية بسبب طبيعته السياقية.', en: 'The system referred the content to human review because it is contextual.', advice_ar: 'لن يظهر المحتوى للجمهور قبل أن يراجعه مشرف.', advice_en: 'The content will not appear publicly until a moderator reviews it.' },
};
function reasonsFor(categories, decision, extraCodes = []) {
  const out = [];
  for (const cat of extraCodes) if (REASONS[cat] && !out.includes(cat)) out.push(cat);
  const map = { insult: ['insult'], threat: ['threat'], hate: ['hate'], sexual: ['sexual'], csam: ['csam'], harassment: ['harassment'], self_harm: ['self_harm'], personal_info: ['personal_info'], doxxing: ['doxxing'], scam: ['scam'], phishing_link: ['phishing_link'], spam: ['spam'], spam_hashtags: ['spam_hashtags'], spam_mentions: ['spam_mentions'], spam_links: ['spam_links'], spam_repeat: ['spam_repeat'], spam_noise: ['spam_noise'], spam_engagement: ['spam_engagement'], illegal_goods: ['illegal_goods'], copyright: ['copyright'], media_unscanned: ['media_unscanned'], media_flagged: ['media_flagged'], vision_error: ['vision_error'], profile_abuse: ['profile_abuse'], username_blocked: ['username_blocked'] };
  for (const c of categories) for (const code of (map[c] || [])) if (REASONS[code] && !out.includes(code)) out.push(code);
  if (decision === 'review' && !out.length) out.push('human_review');
  return out;
}

/* ========================================================================== */
/* 4. Text evaluator                                                          */
/* ========================================================================== */
function targetInfo(v, idx) {
  let strong = false, weak = false;
  for (const d of [-1, -2, 1, 2]) {
    const j = idx + d; if (j < 0 || j >= v.tokens.length) continue;
    for (const x of v.variants[j]) { if (STRONG_TARGET.has(x)) strong = true; if (WEAK_TARGET.has(x)) weak = true; }
  }
  return { strong, weak };
}
const hasMeta = v => { for (const x of v.coreSet) if (META_SET.has(x)) return true; for (const x of v.tokens) if (META_SET.has(x)) return true; return false; };
const hasAttrib = v => { for (const x of v.coreSet) if (ATTRIB_WORDS.includes(x)) return true; return false; };
const hasCriticism = v => { for (const x of v.coreSet) if (CRITICISM_TARGETS.has(x)) return true; return false; };
const hasGroup = v => { for (const x of v.coreSet) if (v._groups && v._groups.has(x)) return true; return false; };

function evaluateText(raw, opts = {}) {
  const v = view(raw);
  const findings = [];
  const seen = new Set();
  const add = (rule, extra = {}) => {
    const key = rule.kind + '|' + rule.cat + '|' + rule.sev + '|' + (extra.idx !== undefined ? '' : '');
    // keep counts but avoid exploding duplicates of same rule
    if (seen.has(rule.cat + '|' + rule.kind)) { const f = findings.find(x => x.cat === rule.cat && x.kind === rule.kind); if (f) f.count++; return; }
    seen.add(rule.cat + '|' + rule.kind);
    findings.push({ cat: rule.cat, kind: rule.kind, sev: rule.sev, hard: !!rule.hard, count: 1, ...extra });
  };
  // single-token rules
  for (let i = 0; i < v.tokens.length; i++) {
    const variants = v.variants[i];
    const cores = new Set([v.core[i], v.tokens[i]]);
    for (const c of variants) cores.add(c);
    for (const c of cores) {
      const rules = SINGLE_RULES.get(c); if (!rules) continue;
      for (const rule of rules) {
        if (rule.kind === 'group') { if (!v._groups) v._groups = new Set(); v._groups.add(c); continue; }
        if (rule.kind === 'animal' || rule.kind === 'insult' || rule.kind === 'harass_med') {
          const ti = targetInfo(v, i);
          const weakOnly = ti.weak && !ti.strong;
          if (rule.kind === 'animal' || NORMAL_ANIMALS.has(c)) { if (!ti.strong && !ti.weak) continue; if (NORMAL_ANIMALS.has(c) && !ti.strong) continue; }
          if (utils.safeWord(v.tokens[i]) ) continue;
          add(rule, { idx: i, targeted: ti.strong || ti.weak, strong: ti.strong });
        } else { add(rule, { idx: i }); }
      }
    }
  }
  // phrase rules
  for (const rule of PHRASE_RULES) {
    const hay = rule.latin ? v.latinStr : v.coreStr;
    if (!hay.includes(' ' + rule.key + ' ')) continue;
    if (rule.kind === 'lure_contact' || rule.kind === 'lure_fin' || rule.kind === 'lure_acc' || rule.kind === 'sale') { add(rule); continue; }
    add(rule);
  }
  // URL analysis
  const urls = extractUrls(v.raw);
  const urlInfo = urls.map(analyzeUrl);
  const suspicious = urlInfo.filter(u => u.suspicious);
  const badUrl = urlInfo.filter(u => u.bad);

  const meta = hasMeta(v), attrib = hasAttrib(v), critique = hasCriticism(v);
  const hasStrong = findings.some(f => f.strong);
  const hasAnyGroup = hasGroup(v);

  // post-processing per finding
  const out = [];
  const cats = new Set(); const codes = [];
  for (const f of findings) {
    if (f.cat === 'minor_marker' || f.cat === 'fin_lure' || f.cat === 'account_lure' || f.cat === 'contact_lure' || f.cat === 'sale_marker' || f.cat === 'hate_group') continue;
    let f2 = { ...f };
    // --- context adjustments ---
    if (f2.cat === 'insult') {
      const isAnimal = ANIMALS.includes(f2.kind) || f2.kind === 'animal';
      // "هذه الحكومة غبية": criticism target + no strong second-person address -> legitimate criticism
      if (critique && !f2.strong) continue;
      if (isAnimal && !f2.targeted) continue;
      if (meta && !f2.strong) continue; // quoting/condemning an insult in a discussion
    }
    if (f2.cat === 'threat') {
      const hasGame = tokensIncludeAny(v, GAME_SOFTENERS);
      if (hasGame) { f2.soften = true; f2.decision = 'review'; }
      if (attrib || meta) { f2.soften = true; f2.decision = 'review'; codes.push('human_review'); }
    }
    if (f2.cat === 'hate' || (f2.cat === 'sexual' && f2.kind === 'sexual')) {
      if ((meta || attrib) && !(f2.cat === 'csam')) { f2.soften = true; f2.decision = 'review'; codes.push('human_review'); }
    }
    if (f2.cat === 'harassment' && f2.kind === 'harass_hard') {
      if (attrib) { f2.soften = true; f2.decision = 'review'; }
      if (meta && !hasStrong) { f2.soften = true; f2.decision = 'review'; }
      if (critique && !f2.strong && f2.cat === 'harassment' && f2.kind === 'harass_med') continue;
    }
    if (f2.cat === 'harassment' && f2.kind === 'harass_med') {
      if (critique && !f2.strong) continue;
      if (meta && !f2.strong) continue;
    }
    if (f2.cat === 'self_harm') {
      if (meta && !/بدي|نفسي|حالي|my life|myself|wanna|want to|i /i.test(v.norm)) continue;
      f2.decision = 'review';
    }
    if (f2.cat === 'doxxing') { f2.decision = 'reject'; if (meta && !/افضح|فضح|expose/i.test(v.norm)) { f2.soften = true; f2.decision = 'review'; } }
    out.push(f2);
  }

  // hate speech = protected group + (dehumanising predicate | insult | hate verb)
  if (hasAnyGroup) {
    const pred = findings.find(f => f.cat === 'hate' && f.kind === 'hate_pred');
    const ins = findings.find(f => f.cat === 'insult' && !f.soften);
    const verbHit = HATE_VERBS.some(w => v.coreSet.has(w) || v.tokens.includes(w));
    if (pred || (ins && (ins.targeted || ins.strong || verbHit)) || (verbHit && ins)) {
      const soften = meta || attrib;
      addHate(out, soften, pred, ins);
    } else if (pred && (meta || attrib)) {
      addHate(out, true, pred, null);
    }
  }
  // CSAM: minor marker + sexual finding, or direct csam rule
  const minor = findings.some(f => f.cat === 'minor_marker');
  const csamDirect = findings.find(f => f.cat === 'csam');
  const sexualFinding = findings.find(f => f.cat === 'sexual');
  if (csamDirect || (minor && sexualFinding)) {
    out.push({ cat: 'csam', kind: 'csam', sev: 'critical', hard: true, decision: 'reject', count: 1 });
  }
  // self-harm: token "انتحر" alone (not a second-person command)
  if (findings.some(f => f.cat === 'harassment' && f.kind === 'harass_hard' && /انتحر/.test(v.norm)) && !hasStrong) {
    // "انتحر" without a target -> treat as self-harm mention, human review
    const hIdx = out.findIndex(f => f.cat === 'harassment' && f.kind === 'harass_hard');
    if (hIdx >= 0 && !out[hIdx].strong) out.splice(hIdx, 1, { cat: 'self_harm', kind: 'selfharm', sev: 'high', decision: 'review', count: 1 });
  }

  // --- URL / scam / spam signals ---
  const lureFin = findings.some(f => f.kind === 'lure_fin');
  const lureAcc = findings.some(f => f.kind === 'lure_acc');
  const lureContact = findings.some(f => f.kind === 'lure_contact');
  const sale = findings.some(f => f.kind === 'sale');
  const illegal = findings.some(f => f.kind === 'illegal');
  if (lureAcc && (urls.length > 0 || lureContact)) out.push({ cat: 'scam', kind: 'scam', sev: 'high', hard: true, decision: 'reject', count: 1 });
  else if (lureAcc) out.push({ cat: 'scam', kind: 'scam', sev: 'high', decision: 'review', count: 1 });
  if (lureFin && (urls.length > 0 || lureContact)) out.push({ cat: 'scam', kind: 'scam', sev: 'high', hard: true, decision: 'reject', count: 1 });
  else if (lureFin && (sale || badUrl.length)) out.push({ cat: 'scam', kind: 'scam', sev: 'medium', decision: 'review', count: 1 });
  else if (lureFin && urls.length === 0) out.push({ cat: 'scam', kind: 'scam', sev: 'low', decision: 'review', count: 1 });
  if (badUrl.length) out.push({ cat: 'phishing', kind: 'bad_url', sev: 'medium', decision: 'review', count: badUrl.length });
  else if (suspicious.length) out.push({ cat: 'phishing', kind: 'suspicious_url', sev: 'low', decision: 'review', count: suspicious.length });
  if (illegal && sale) out.push({ cat: 'illegal_goods', kind: 'illegal', sev: 'high', hard: true, decision: 'reject', count: 1 });
  else if (illegal) out.push({ cat: 'illegal_goods', kind: 'illegal', sev: 'low', decision: 'review', count: 1 });
  if (findings.some(f => f.kind === 'copyright')) out.push({ cat: 'copyright', kind: 'copyright', sev: 'low', decision: 'review', count: 1 });

  // --- personal data (on raw text) ---
  const pi = detectPersonalInfo(v.raw);
  if (pi.length) {
    const doxx = findings.some(f => f.cat === 'doxxing' && !f.soften);
    out.push({ cat: doxx ? 'doxxing' : 'personal_info', kind: 'personal_info', sev: doxx ? 'high' : 'medium', hard: doxx, decision: doxx ? 'reject' : 'needs_edit', count: pi.length, items: pi });
  }
  // --- spam signals ---
  const hashtags = (v.raw.match(/#[\p{L}\p{N}_]+/gu) || []).length;
  const mentions = (v.raw.match(/@[A-Za-z0-9_.]+/g) || []).length;
  if (hashtags > 12) out.push({ cat: 'spam_hashtags', kind: 'spam_hashtags', sev: 'low', decision: 'needs_edit', count: hashtags });
  if (mentions > 10) out.push({ cat: 'spam_mentions', kind: 'spam_mentions', sev: 'low', decision: 'needs_edit', count: mentions });
  if (urls.length >= 4) out.push({ cat: 'spam_links', kind: 'spam_links', sev: 'low', decision: 'needs_edit', count: urls.length });
  if (/(.)\1{9,}/u.test(v.norm) || repeatedWord(v.tokens)) out.push({ cat: 'spam_noise', kind: 'spam_noise', sev: 'low', decision: 'needs_edit', count: 1 });
  if (findings.some(f => f.kind === 'spam_engage')) out.push({ cat: 'spam_engagement', kind: 'spam_engagement', sev: 'low', decision: 'needs_edit', count: 1 });

  // --- aggregate ---
  let reject = false, needsEdit = false, review = false, critical = false;
  let severity = 'none';
  const SEV = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
  const CAT_OF = { phishing: 'phishing_link', personal_info: 'personal_info', doxxing: 'doxxing' };
  for (const f of out) {
    f.cat = CAT_OF[f.cat] || f.cat;
    if (f.sev && SEV[f.sev] > SEV[severity]) severity = f.sev;
    cats.add(f.cat);
    if (f.soften) { review = true; continue; }
    const d = f.decision || (f.hard ? 'reject' : f.cat === 'insult' || f.cat === 'harassment' || f.cat.startsWith('spam') ? 'needs_edit' : 'review');
    if (d === 'reject') reject = true;
    else if (d === 'needs_edit') needsEdit = true;
    else if (d === 'review') review = true;
    if (f.cat === 'csam') { critical = true; reject = true; severity = 'critical'; }
  }
  let decision = reject ? 'rejected' : (needsEdit ? 'needs_edit' : (review ? 'review' : 'accepted'));
  if (!out.length) severity = 'none';
  // profile context fallback
  if (opts.context === 'profile' && decision !== 'accepted') {
    if (decision === 'needs_edit') decision = 'needs_edit';
  }
  const categories = [...cats];
  return { decision, severity, categories, reasons: reasonsFor(categories, decision, codes), findings: out, meta, attrib, critical };
}
function addHate(out, soften, pred, ins) {
  const sev = ins && ins.sev === 'high' ? 'high' : 'high';
  out.push({ cat: 'hate', kind: 'hate', sev, hard: true, soften: !!soften, decision: soften ? 'review' : 'reject', count: 1 });
}
function tokensIncludeAny(v, set) { for (let i = 0; i < v.tokens.length; i++) for (const x of v.variants[i]) if (set.has(x)) return true; return false; }
function repeatedWord(tokens) {
  if (tokens.length < 6) return false;
  const m = {};
  for (const t of tokens) { if (t.length < 2) continue; m[t] = (m[t] || 0) + 1; if (m[t] > 6 && m[t] / tokens.length > 0.6) return true; }
  return false;
}
function extractUrls(raw) {
  const re = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+|\b[a-z0-9][a-z0-9-]{1,}\.(?:com|net|org|ly|tk|xyz|top|click|link|shop|online|site|info|biz|ru|cn|ga|cf|gq|ml|zip|mov|co|io|app|me|live|store|icu|buzz|rest|monster|quest)\b(?:\/[^\s<>"'`]*)?/gi;
  const m = String(raw || '').match(re) || [];
  return [...new Set(m.map(u => u.replace(/[),.;!?]+$/, '').toLowerCase()))];
}
const SHORTENERS = ['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'cutt.ly', 'rb.gy', 'is.gd', 'ow.ly', 'rebrand.ly', 'shorturl.at', 'tiny.cc', 't.ly', 'buff.ly', 's.id', 'bit.do', 'shorte.st', 'adf.ly', 'bc.vc', 'x.co', 'lnkd.in'];
const URL_KW = /(login|signin|sign-in|verify|verification|secure|account|update|wallet|bonus|free|gift|prize|claim|win|winner|crypto|airdrop|giveaway|password|bank|paypal|whatsapp|telegram|otp|confirm|support|helpdesk|reward|promo|refund|invoice|netflix|instagram|facebook|steam|apple|google|billing)/;
function analyzeUrl(u) {
  let host = u; try { host = new URL(u.startsWith('http') ? u : 'https://' + u).hostname.toLowerCase(); } catch { host = u.split('/')[0].toLowerCase(); }
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const shortener = SHORTENERS.some(s => host === s || host.endsWith('.' + s));
  const kw = URL_KW.test(u);
  const suspicious = shortener || isIp;
  const bad = (kw && (shortener || isIp)) || (host.split('.').length >= 4 && kw);
  return { url: u, host, isIp, shortener, kw, suspicious, bad };
}
function detectPersonalInfo(raw) {
  const hits = [];
  const s = String(raw || '');
  const emails = s.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  if (emails.length) hits.push('email');
  const phones = s.match(/(?:\+?963|00963|0)?9\d{8}\b|\b\d{12,15}\b|(?:\+?\d{1,3}[\s-]?)?\(?\d{3}\)?[\s-]?\d{3}[\s-]?\d{4}\b/g) || [];
  if (phones.length) hits.push('phone');
  if (/(?:0x[a-f0-9]{30,}|bc1[a-z0-9]{25,})/i.test(s)) hits.push('wallet');
  if (/(?:رقم الهويه|رقم البطاقه|رقم الحساب|المحفظه|account number|iban)\s*[:：]?\s*\d{4,}/i.test(s)) hits.push('id_number');
  if (/(?:عنوان بيتي|عنوان منزلي|اسكن في|ساكن في|home address)\s+[^.\n]{4,}/i.test(s)) hits.push('address');
  return hits;
}
const utils = { safeWord: t => false }; // reserved hook for future allow-list exceptions

/* username screening (registration) */
function checkUsername(username) {
  const v = view(username);
  for (let i = 0; i < v.tokens.length; i++) {
    for (const c of new Set([v.tokens[i], v.core[i], ...v.variants[i]])) {
      const rules = SINGLE_RULES.get(c);
      if (rules && rules.some(r => ['insult', 'sexual', 'hate_pred', 'csam', 'threat', 'harass_hard'].includes(r.kind))) return { ok: false, reason: 'username_blocked' };
    }
  }
  if (/(hitler|nazi|isis|داعش|قحبه|sex|porn|fuck)/i.test(normalize(username))) return { ok: false, reason: 'username_blocked' };
  return { ok: true };
}

/* ========================================================================== */
/* 5. Content standards (public policy, ar + en)                              */
/* ========================================================================== */
function buildStandards() {
  return {
    version: '1.0', updated: '2026-12-16', name: 'SOCIA COMMUNITY STANDARDS & CONTENT MODERATION',
    summary_ar: 'تطبّق معايير SOCIA على كل المحتوى: المنشورات النصية والصور والفيديو، التعليقات والردود، القصص والريلز، أسماء المستخدمين والصور الشخصية والنبذات، والرسائل عند الإبلاغ عنها أو عند توفر المجموعات وفق ضوابط الخصوصية، والمحتوى المعدّل أو المعاد نشره.',
    summary_en: 'SOCIA standards apply to all content: text, photo and video posts, comments and replies, stories and reels, usernames, profile pictures and bios, messages when reported (or groups when available under privacy rules), and edited or reposted content.',
    applies_to: [
      { ar: 'المنشورات النصية والصور والفيديو', en: 'Text, photo and video posts' },
      { ar: 'التعليقات والردود', en: 'Comments and replies' },
      { ar: 'القصص والريلز', en: 'Stories and reels' },
      { ar: 'أسماء المستخدمين والصور الشخصية والنبذات', en: 'Usernames, profile pictures and bios' },
      { ar: 'الرسائل عند الإبلاغ عنها فقط؛ لا تُفحص الرسائل الخاصة تلقائيًا', en: 'Messages only when reported; private messages are not scanned automatically' },
      { ar: 'المحتوى الذي يُعدَّل أو يُعاد نشره', en: 'Edited or reposted content' },
    ],
    prohibited: [
      { id: 1, ar: 'العنصرية وخطاب الكراهية والتحريض على التمييز', en: 'Racism, hate speech and incitement to discrimination' },
      { id: 2, ar: 'التهديدات والتحريض على العنف والجرائم', en: 'Threats and incitement to violence or crime' },
      { id: 3, ar: 'التنمر والتحرش والإهانة والتشهير', en: 'Bullying, harassment, insults and defamation' },
      { id: 4, ar: 'الاستغلال الجنسي وأي محتوى جنسي يتعلق بالأطفال', en: 'Sexual exploitation and any sexual content involving children' },
      { id: 5, ar: 'المحتوى الجنسي الصريح المخالف للسياسة', en: 'Sexually explicit content that violates the policy' },
      { id: 6, ar: 'نشر البيانات الشخصية أو الصور الخاصة دون موافقة', en: 'Sharing personal data or private images without consent' },
      { id: 7, ar: 'الاحتيال وانتحال الشخصيات والتصيّد والروابط الضارة', en: 'Fraud, impersonation, phishing and malicious links' },
      { id: 8, ar: 'السبام والحسابات الآلية والتلاعب بالتفاعل', en: 'Spam, automated accounts and engagement manipulation' },
      { id: 9, ar: 'انتهاك حقوق النشر والملكية الفكرية', en: 'Copyright and intellectual-property violations' },
      { id: 10, ar: 'تشجيع إيذاء النفس أو إيذاء الآخرين', en: 'Encouraging self-harm or harm to others' },
      { id: 11, ar: 'المعلومات المضللة التي قد تسبب ضررًا جسيمًا', en: 'Misinformation that may cause serious harm' },
      { id: 12, ar: 'الترويج للأنشطة والسلع والخدمات المحظورة قانونيًا', en: 'Promotion of illegal activities, goods and services' },
    ],
    decisions: [
      { key: 'accepted', ar: 'مقبول — يُنشر المحتوى ويظهر للجمهور.', en: 'Accepted — the content is published.' },
      { key: 'rejected', ar: 'مرفوض — يُمنع نشر المحتوى المخالف بوضوح أو الخطير.', en: 'Rejected — clearly or seriously violating content is not published.' },
      { key: 'review', ar: 'قيد المراجعة — لا يظهر للآخرين حتى يراجعه مشرف بشري.', en: 'Under review — hidden from others until a human moderator reviews it.' },
      { key: 'needs_edit', ar: 'يحتاج إلى تعديل — يظهر لك السبب ويمكنك تعديل المحتوى وإعادة إرساله.', en: 'Needs edits — you see the reason and can edit and resubmit.' },
    ],
    sanctions: [
      { ar: 'تنبيه المستخدم عند أول مخالفة بسيطة.', en: 'User warning for a first minor violation.' },
      { ar: 'إزالة المحتوى المخالف.', en: 'Removal of the violating content.' },
      { ar: 'تقييد بعض الميزات مؤقتًا (النشر والتعليق) عند التكرار.', en: 'Temporary feature restriction (posting/commenting) for repeat violations.' },
      { ar: 'تعليق الحساب مؤقتًا في المخالفات المتكررة أو الخطيرة (إجراء احترازي).', en: 'Temporary account suspension for repeated or serious violations (protective measure).' },
      { ar: 'حظر الحساب في المخالفات الجسيمة أو المتكررة — بقرار بشري.', en: 'Account ban for severe or repeated violations — decided by a human.' },
    ],
    appeals: { ar: 'لكل مستخدم معرفة سبب القرار، وتقديم اعتراض وطلب مراجعة بشرية من «سجل المراجعة» في الإعدادات، ومعرفة نتيجة الاعتراض.', en: 'Every user can see the reason for a decision, appeal it and request human review from “Review history” in Settings, and see the outcome.' },
    privacy: { ar: 'الفحص والتحقق يتمان على الخادم. المحتوى المرفوض أو قيد المراجعة لا يظهر في الخلاصة أو البحث أو الملف الشخصي. لا تُفحص الرسائل الخاصة تلقائيًا؛ تُراجع فقط عند الإبلاغ عنها. قرارات المراجعة محفوظة في سجل آمن ولا يمكن للمشرف تجاوز صلاحياته.', en: 'Checks run on the server. Rejected or pending content never appears in the feed, search or profiles. Private messages are not scanned automatically; they are reviewed only when reported. Moderation decisions are kept in a secure log and moderators cannot exceed their permissions.' },
    limitations: { ar: 'المراجعة الآلية لا تكتشف كل المخالفات بنسبة 100%. تعتمد SOCIA على المراجعة الآلية والبشرية معًا، وتُحال الحالات السياقية إلى مشرف بشري. فحص الصور والفيديو يحتاج خدمة رؤية حاسوبية؛ عند غيابها تُراجع الوسائط بشريًا ولا ندّعي أنها فُحصت آليًا.', en: 'Automated review does not catch 100% of violations. SOCIA combines automated and human review, and contextual cases are referred to a human moderator. Photo/video analysis needs a computer-vision service; without one, media is reviewed by humans and we do not claim it was analysed automatically.' },
  };
}

module.exports = { normalize, view, evaluateText, checkUsername, extractUrls, buildStandards, REASONS, reasonsFor };
