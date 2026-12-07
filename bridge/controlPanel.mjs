import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * The control panel (Юг-Трансфер) over JARVIS's core, for the model.
 *
 * His own short phrases («открой панель», «вернись к ядру», «открой
 * статистику инстаграма», and several of them in one sentence) are carried out
 * on the page with no model turn (intents.ts parsePanelSequence). Anything
 * else that asks for the panel — a request mixed with a question, worded in a
 * way the page does not parse — reaches the model, which until now had no way
 * to move the panel and could only say it had.
 *
 * This is that way. Like the camera (vision.mjs) it asks the page and waits:
 * the page carries the steps out the same way it does its own (panelDrive.ts),
 * waits for the panel to confirm each one, and answers with what actually
 * happened. The sections are the panel's own registry (its registry.json),
 * named in words — nothing here lists them, so a section the panel adds is
 * reachable at once.
 *
 * It only changes what is on screen. It does not sign in to the panel, press
 * anything in it or change any data; the panel's own sign-in and confirmations
 * stay the user's.
 */

const DESCRIPTION = `Open, move or close the Юг-Трансфер control panel shown over your core on the user's screen.

Use it whenever the user asks to open/show the panel (панель управления, проект Юг-Трансфер), to go to one of its
sections or tabs (Обзор, Агенты, Instagram and its tabs Видео/Фото/История/Подключение/Статистика, Диспетчер,
Древо проекта, Задачи и журнал, Настройки …), or to close it and return to the core (вернись к ядру).

Pass the steps in the order asked. A section opens the panel by itself. Name sections and tabs in words, as the
user did; the panel's registry resolves them. action "list" returns the sections and tabs that exist now.

The result says what the panel actually did. Say only that: if ok is false or a step is missing from "done",
the action did NOT happen — say so plainly. When "said" is given you may say it word for word. Never claim the
panel opened or moved before this tool returned. Opening a section does not read its data: for Instagram figures
use the Instagram tools.`

const STEP = z.object({
  action: z.enum(['open', 'close', 'section', 'list']).describe('open: put the panel up; section: go to a section (and tab); close: back to the core; list: what sections exist'),
  section: z.string().max(80).optional().describe('For "section": the section as named, e.g. "Instagram", "диспетчер", "настройки"'),
  tab: z.string().max(40).optional().describe('Optional tab inside the section, e.g. "статистика", "фото"'),
})

/**
 * @param {(kind: string, args: object, timeoutMs?: number) => Promise<any>} ask
 *   Sends a request to the page and resolves with its reply.
 */
export function controlPanelServer(ask) {
  return createSdkMcpServer({
    name: 'jarvis_panel',
    version: '1.0.0',
    instructions:
      'The Юг-Трансфер control panel shown over your core. Use panel_control to open it, go to its sections and tabs, ' +
      'and close it; report only what the tool says was done.',
    // Behind tool search «открой панель» would find nothing and become a sentence instead of an action.
    alwaysLoad: true,
    tools: [
      tool('panel_control', DESCRIPTION, { steps: z.array(STEP).min(1).max(6) }, async (args) => {
        let reply
        try {
          // The first open loads the panel's frame: up to 12 s for it, a few more for the moves after it.
          reply = await ask('panel_control', { steps: args.steps }, 45_000)
        } catch (err) {
          return {
            isError: true,
            content: [{ type: 'text', text: `The panel was not reached: ${err?.message ?? err}. Nothing was done; tell the user so.` }],
          }
        }
        const { type: _t, id: _i, ...result } = reply ?? {}
        return {
          ...(result.ok === true ? {} : { isError: true }),
          content: [{ type: 'text', text: JSON.stringify(result) }],
        }
      }),
    ],
  })
}
