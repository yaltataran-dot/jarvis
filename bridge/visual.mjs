/**
 * Whether the user asked to SEE something this turn.
 *
 * A composed panel (`display`, or a `blade` of kind markup) goes up only when
 * they did. Measured on "Глянь погоду в Москве": every run searched, spoke, and
 * then composed a weather card nobody asked for — the panel's markup is model
 * output, written after the spoken answer, and the turn was not over until it
 * was. The tool's own description told it to ("If you searched, show the
 * results"), against the system prompt's "a spoken answer they did not ask to
 * see needs no blade at all".
 *
 * Deliberately about the words, not the topic: "глянь погоду" is "look it up",
 * not "put it on screen"; "покажи погоду" is a request to see it. Pictures,
 * articles, video and the camera open as blades of their own kinds and are not
 * judged here — they are asked for by name ("открой камеру", "найди фото").
 */

const SEE = new RegExp(
  [
    // Russian: show, put on screen, display, a panel, draw, a table, a chart,
    // a diagram, a list on screen, visually.
    'покажи', 'показать', 'покажите', 'показывай', 'выведи', 'вывести', 'отобрази',
    'на экран', 'на экране', 'на панел', 'панель', 'нарисуй', 'таблиц', 'график',
    'диаграмм', 'схем', 'визуал', 'наглядно', 'дай посмотреть', 'хочу увидеть',
    'хочу посмотреть', 'посмотреть на',
    // English.
    'show', 'display', 'on screen', 'on the screen', 'panel', 'draw', 'table',
    'chart', 'graph', 'diagram', 'visuali[sz]e', 'let me see',
  ].join('|'),
  'iu',
)

/**
 * A written result asked for (owner TZ 06.12.2026): a text, a spec, a prompt, a document or code, to be given in
 * writing, ready to copy — so a markup blade with it is allowed. Both a verb of handing over and the thing are needed:
 * «напиши ТЗ», «пришли промпт», «скинь код», «дай текст письменно».
 */
const WRITE_VERB = /(?:^|[^\p{L}])(?:пришли|присылай|прислать|напиши|написать|скинь|скинуть|дай|дайте|выдай|отправь|отправить|подготовь|составь|сформируй|сгенерируй|покажи)(?![\p{L}])/iu
const WRITE_THING = /(?:текст|тз(?![\p{L}])|техническ\p{L}* задани|задани\p{L}*|промпт|документ|код(?![\p{L}])|кода|скрипт|конфиг|инструкци|письменно|целиком)/iu

export function asksForWriting(text) {
  const t = String(text ?? '')
  return WRITE_VERB.test(t) && WRITE_THING.test(t)
}

/** True if the question asks for something to be shown — or for a written result to copy. */
export function asksToSee(text) {
  return SEE.test(String(text ?? '')) || asksForWriting(text)
}

/** Handed back to the model when it tries to show something nobody asked to see. */
export const NOT_ASKED_TO_SEE =
  'Not shown: the user did not ask to see anything this turn, so nothing goes on ' +
  'screen. Your spoken answer is the whole answer. Do not call display again ' +
  'this turn and do not mention it.'
