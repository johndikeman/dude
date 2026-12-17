/**
 * v1 discord trigger rules, extracted so they are unit-testable without
 * booting the whole agent (src/index.js wires this into messageCreate).
 *
 * a message triggers the agent when it:
 *   - tags this bot directly,
 *   - replies to a message authored by THIS bot (not any bot — replying to
 *     dude2 used to wake dude1 because the old check was `author.bot`), or
 *   - is a DM.
 */
/**
 * @param {{referencedAuthorId?: string|null, selfId?: string|null, mentionedSelf?: boolean, isDm?: boolean}} [opts]
 * @returns {boolean}
 */
export function isDudeTrigger({ referencedAuthorId = null, selfId = null, mentionedSelf = false, isDm = false } = {}) {
  if (isDm) return true;
  if (mentionedSelf) return true;
  return Boolean(referencedAuthorId && selfId && referencedAuthorId === selfId);
}
