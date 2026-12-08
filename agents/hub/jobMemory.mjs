/**
 * What JARVIS may attach to a voice task from the shared memory (owner TZ 07.12.2026). Pure, for the tests.
 * refs (lesson#12…) stay on the job, so Claude's check credits only what was offered; the pack text goes to the helper's
 * prompt only — job views never carry it, so the jobs API is not another way to read the memory (codex audit).
 */
export const TASK_MAX = 2000
export const memoryRefsOf = (v) => Array.isArray(v) ? v.filter((r) => typeof r === 'string' && /^(lesson|skill|knowledge)#\d{1,9}$/.test(r)).slice(0, 10) : []
export const memoryPackOf = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, TASK_MAX) : '')
