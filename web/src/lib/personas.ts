import type { Persona } from '@shared/types';
import type { BotPatch } from './configApi';

/**
 * What putting a persona on a bot changes: only the fields the persona fills in, so a persona can be just a look,
 * or just a voice, and an empty field never wipes the bot's own. The bot's name changes only when asked.
 */
export function personaPatch(p: Pick<Persona, 'name' | 'label' | 'description' | 'instructions' | 'avatarImage' | 'voice' | 'voiceSpeed' | 'voiceLanguage'>, rename: boolean): BotPatch {
  const patch: BotPatch = {};
  if (rename && p.name.trim()) patch.name = p.name.trim();
  if (p.label.trim()) patch.label = p.label.trim();
  if (p.description.trim()) patch.description = p.description.trim();
  if (p.instructions.trim()) patch.instructions = p.instructions.trim();
  if (p.avatarImage) patch.avatarImage = p.avatarImage;
  if (p.voice) patch.voice = p.voice;
  if (p.voiceSpeed != null) patch.voiceSpeed = p.voiceSpeed;
  if (p.voiceLanguage) patch.voiceLanguage = p.voiceLanguage;
  return patch;
}
