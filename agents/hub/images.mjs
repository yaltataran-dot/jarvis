/**
 * What an image agent is told, and what it is never given.
 *
 * Only a short description of the picture goes to the agent: no customer data of any kind. A request that carries a
 * phone number, an e-mail, a link, a long number or the words of a personal document is refused here, before any agent.
 */

const BASE_THEME = 'a modern, comfortable black minivan of a premium transfer service on a scenic road in the south of Russia'

const REFUSE = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/u, 'адрес почты'],
  [/https?:\/\/|www\.|\b[a-z0-9-]+\.(ru|com|net|org|su|рф)\b/iu, 'ссылка'],
  [/(?:\+?\d[\s().-]*){7,}/u, 'телефон или длинное число'],
  [/паспорт|снилс|\bинн\b|банковск\w* карт|номер карт|cvv|пароль|password|токен|token/iu, 'персональные данные'],
  [/клиент[а-я]*\s+[А-ЯЁ][а-яё]+|пассажир[а-я]*\s+[А-ЯЁ][а-яё]+|заказ\s*(№|#|номер)/u, 'данные клиента'],
]

/** @returns {{ok: true, theme: string} | {ok: false, error: string}} */
export function guardTheme(raw) {
  const t = String(raw ?? '')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (t.length > 300) return { ok: false, error: 'Описание слишком длинное: до 300 символов.' }
  for (const [re, what] of REFUSE) if (re.test(t)) return { ok: false, error: `В описании есть ${what}. Агентам не передаются данные клиентов: опишите только, что должно быть на картинке.` }
  return { ok: true, theme: t }
}

/**
 * A caption for the Instagram queue. It never reaches an agent, but it is published, so the same refusal of customer data applies;
 * a link or the company's own phone is allowed here (a caption is the company speaking).
 * @returns {{ok: true, caption: string} | {ok: false, error: string}}
 */
export function guardCaption(raw) {
  const t = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f]+/g, ' ')
    .trim()
  if (t.length > 2200) return { ok: false, error: 'Подпись слишком длинная: Instagram принимает до 2200 символов.' }
  for (const [re, what] of [REFUSE[0], REFUSE[3], REFUSE[4]]) if (re.test(t)) return { ok: false, error: `В подписи есть ${what}. Данные клиентов в публикации не попадают.` }
  return { ok: true, caption: t }
}

const VARIATIONS = [
  'a winding mountain road with green hills and a rocky ridge, afternoon light',
  'the Black Sea coastal road at golden hour, sea visible, palm and cypress trees',
  'an airport terminal curb at dusk, warm lights, no readable signs',
  'a resort town street in the morning, mountains behind, clean modern look',
  'a serpentine pass with a view over a valley, early morning mist',
  'a highway at sunset with the road curving ahead, dramatic sky',
  'a close three-quarter view beside a mountain lake, calm water',
  'a modern city embankment in the evening, soft reflections on the car',
  'a country road between sunflower or vineyard fields, clear summer day',
  'a hotel entrance with a stone driveway, premium evening light, no people visible',
]

/** What Codex is told about the attached brand style reference (only for Yug-Transfer's Instagram jobs, when the owner set one). */
export const REFERENCE_NOTE = `
Attached image: the brand style reference of Юг-Трансфер (Yug-Transfer). Follow its colour palette, composition, lighting, styling and overall look, so that the new photograph clearly belongs to the same branded series. Create a NEW, ORIGINAL photograph for this brief: do not copy, trace or reproduce the reference image, its exact scene or framing, and take no text, logos, watermarks or people from it.`

/**
 * A BACKGROUND for an Instagram banner of Yug-Transfer. The server lays the real brand layer over it afterwards (the original
 * logo, «ЗАБЕРЁМ ОТ ДВЕРИ», the four benefits, the call to action, the phone, the site, Telegram — agents/brand),
 * so the picture keeps the places of that layer free and carries no text of its own (drawn text would be garbled and doubled).
 */
/** The approved text of the banner (the reference of 01.12.2026): used only when Codex's own copy fails the checks. */
export const DEFAULT_COPY = Object.freeze({
  headline: 'Заберём',
  plate: 'от двери',
  subtitle: 'Подача автомобиля к вашему адресу',
  benefits: ['Точно ко времени', 'Поможем с багажом', 'Комфортная машина', 'В любую точку России'],
  cta: 'Закажите поездку прямо сейчас!',
})
/** What is true of the company, from its own reference poster — the only promises a banner may make. */
const FACTS = 'трансфер и поездки на автомобиле с водителем; подача автомобиля к адресу клиента («от двери»); пунктуальность, подача точно ко времени; водитель поможет с багажом; комфортный автомобиль; поездки в любую точку России, в том числе до аэропорта и вокзала, по городу и между городами; заказ по телефону, на сайте или в Telegram'
/** Words that make a promise the company never made (prices, discounts, guarantees, round the clock…). */
const UNVERIFIED = /руб|₽|\bр\.|цен[аеуы]|стоимост|скидк|акци|бесплат|дешев|дёшев|бонус|промокод|подар|гаранти|круглосуточ|24|лиценз|страхов|самый|самая|самое|лучш|№|номер один|vip|вип|минут[аы]? |час[аов]* ожидан|мерседес|mercedes|тойот|toyota|бизнес-класс|премиум-класс/iu
const LIMITS = { headline: 16, plate: 14, subtitle: 52, benefit: 26, cta: 36 }
const TEXT_RE = /^[А-ЯЁа-яё][А-ЯЁа-яё ,.!?—–«»:-]*$/u

/**
 * Codex's copy for one banner, checked: the five fields there, Russian letters and plain punctuation only (no digits, no Latin),
 * no unverified promise, within the lengths of the layout, no doubled spaces. Spelling is checked by the hub (hunspell).
 * @returns {{ok: true, copy: object} | {ok: false, error: string}}
 */
export function checkCopy(raw) {
  const c = raw && typeof raw === 'object' ? raw : null
  if (!c) return { ok: false, error: 'нет текста' }
  const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')
  const copy = { headline: clean(c.headline), plate: clean(c.plate), subtitle: clean(c.subtitle), benefits: Array.isArray(c.benefits) ? c.benefits.map(clean) : [], cta: clean(c.cta) }
  if (copy.benefits.length !== 4) return { ok: false, error: 'преимуществ не четыре' }
  const fields = [['headline', copy.headline, LIMITS.headline], ['plate', copy.plate, LIMITS.plate], ['subtitle', copy.subtitle, LIMITS.subtitle], ['cta', copy.cta, LIMITS.cta], ...copy.benefits.map((b, i) => [`benefit${i + 1}`, b, LIMITS.benefit])]
  for (const [name, text, max] of fields) {
    if (!text) return { ok: false, error: `${name}: пусто` }
    if (text.length > max) return { ok: false, error: `${name}: длиннее ${max} знаков` }
    if (!TEXT_RE.test(text)) return { ok: false, error: `${name}: недопустимые знаки` }
    if (UNVERIFIED.test(` ${text.toLowerCase()} `)) return { ok: false, error: `${name}: недостоверное обещание` }
  }
  return { ok: true, copy }
}
/** The words of a copy, for the spelling check. */
export const copyWords = (copy) => [copy.headline, copy.plate, copy.subtitle, copy.cta, ...copy.benefits].join(' ').match(/[А-ЯЁа-яё-]+/gu) ?? []

/** Codex's answer: the JSON object in it, if any. */
export function parseCopy(text) {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ''))
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}

export function bannerPrompt(theme, n, total, scene = '', withReference = false, recent = []) {
  const subject = theme || BASE_THEME
  const variation = scene
    ? `\nThis is background ${n} of ${total} in one advertising series. This background's scene: ${scene}.${total > 1 ? ' Make it clearly different from the others: place, angle, time of day.' : ''}`
    : `\nSetting: ${VARIATIONS[(n - 1) % VARIATIONS.length]}.`
  const ref = withReference
    ? `\nAttached image: the brand reference of Юг-Трансфер, an advertising poster. Take from it the colour palette (black, deep night tones, warm orange and golden light), the lighting, the contrast and the premium mood, so the backgrounds clearly belong to the same brand. Do NOT copy the poster itself, its scene, its texts, logo, icons or plates — the real ones are put over the background afterwards by our server. The reference is a model of the LOOK only, not of the words.`
    : ''
  const used = recent.length ? `\nAlready used on recent banners — do NOT repeat or closely paraphrase these headlines and subtitles:\n${recent.map((r) => `- ${r}`).join('\n')}` : ''
  const copywriting = `

THEN, AS A COPYWRITER: write the advertising text of THIS banner yourself, in Russian, for the picture you just made — its place, season, time of day, weather and the purpose of the trip (airport, station, sea, mountains, business, family, night arrival…). Be creative and specific; no generic filler. The server prints it over the picture in the brand layout:
- "headline": the first line of the big title, 1–2 words, at most 16 characters (printed in capitals, white);
- "plate": the second line of the title on the orange plate, 1–3 words, at most 14 characters (capitals);
- "subtitle": one short phrase under the title, at most 52 characters;
- "benefits": exactly 4 short benefits for the icons clock, luggage, car, map pin — in this order, each at most 26 characters;
- "cta": the call to order, at most 36 characters.
Only what is TRUE of the company: ${FACTS}. Never prices, sums, discounts, promotions, gifts, guarantees, «круглосуточно», car brands, «лучший/самый», licences, insurance, numbers or digits of any kind. Correct Russian spelling and punctuation, sentence case (no capitals inside except the first letter), no Latin letters, no emoji, no hashtags.${used}

Your whole reply after generating the image: ONLY this JSON object, nothing else:
{"headline": "...", "plate": "...", "subtitle": "...", "benefits": ["...", "...", "...", "..."], "cta": "..."}`
  return `Use your built-in image generation tool (image_generation) to create exactly ONE image. Do not draw it with code, scripts or any other tool or library, and do not call any web API.

Brief: a realistic, premium advertising BACKGROUND photograph for an Instagram banner of a passenger transfer company. Subject: ${subject}. If the subject names no vehicle, show a modern comfortable black minivan. Professional automotive photography, cinematic warm light, rich contrast. Vary the places across the series: mountain serpentines, sea coast roads, airport terminals, city streets at night, hotel entrances.${variation}${ref}
Layout of the banner (the company's logo, headline, a column of four benefits, an orange call-to-action bar and contacts are placed over the picture afterwards — leave room for them): keep the TOP 45% of the frame calm and simple (sky, soft distant background, no bright details); keep the LEFT 40% of the frame between 45% and 78% of its height uncluttered and fairly dark; place the vehicle fully visible in the RIGHT half of the frame, its body between about 45% and 80% of the height; keep the BOTTOM 20% simple (road, asphalt, shadow).
Strict rules for the IMAGE: no text, letters or numbers anywhere in the picture, no logos, no signs, no watermarks, no readable license plates, no identifiable real people. Vertical portrait format, 4:5 aspect ratio. Generate only one image, do not retry.${copywriting}`
}

/** `scene`: this picture's own scene from the series concept JARVIS wrote (already checked by guardTheme), or none. */
export function imagePrompt(theme, n, total, scene = '', withReference = false) {
  const subject = theme || BASE_THEME
  const variation = scene
    ? `\nThis is picture ${n} of ${total} in one advertising series with a common concept. This picture's scene: ${scene}.${total > 1 ? ' Make it clearly different from the other pictures of the series.' : ''}`
    : total > 1
      ? `\nThis is picture ${n} of ${total} in a series: make it clearly different from the others in place, angle and time of day. Setting hint: ${VARIATIONS[(n - 1) % VARIATIONS.length]}.`
      : ''
  return `Use your built-in image generation tool (image_generation) to create exactly ONE image. Do not draw it with code, scripts or any other tool or library, and do not call any web API.

Brief: a realistic advertising photograph for the Instagram of a passenger transfer company. Subject: ${subject}. If the subject names no vehicle, show a modern comfortable black minivan. Professional automotive photography, natural light, premium atmosphere.${variation}${withReference ? REFERENCE_NOTE : ''}
Strict rules: no text, no logos, no watermarks, no readable license plates, no identifiable real people. Vertical portrait format, 4:5 aspect ratio.

Generate only one image, do not retry, and reply with the single word: done.`
}
