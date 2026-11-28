import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';

/**
 * Opens a bot's (or team's) chat: in place inside GnoesisWork, or the main chat from HQ activity. Selecting a bot that is already selected changes
 * nothing in the store, so the chat would not open; in that case switch to the chat tab directly.
 */
export function openBotChat(id: string) {
  // openChat opens it in place inside GnoesisWork, or as the main chat elsewhere (HQ activity's board).
  if (useStore.getState().selectedBotId === id) useConfigUI.getState().openChat();
  else useStore.getState().selectBot(id);
}
