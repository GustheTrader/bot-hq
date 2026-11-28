import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';

/**
 * Opens a bot's (or team's) chat in place inside GnoesisWork. Selecting a bot that is already selected changes
 * nothing in the store, so the chat would not open; in that case switch to the chat tab directly.
 */
export function openBotChat(id: string) {
  if (useStore.getState().selectedBotId === id) useConfigUI.getState().setWorkTab('chat');
  else useStore.getState().selectBot(id);
}
