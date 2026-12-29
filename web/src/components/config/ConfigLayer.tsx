import { useConfigUI } from '../../configStore';
import { lazyPage } from '../../lib/lazyPage';

const AppSettings = lazyPage(() => import('./AppSettings'), 'AppSettings', true);
const BotSettingsModal = lazyPage(() => import('./BotSettingsModal'), 'BotSettingsModal', true);

/** Overlays owned by the settings feature: bot settings dialog and the app settings page. */
export function ConfigLayer() {
  const botSettings = useConfigUI((s) => !!s.botSettings);
  const appSettings = useConfigUI((s) => !!s.appSettings);
  return (
    <>
      {appSettings && <AppSettings />}
      {botSettings && <BotSettingsModal />}
    </>
  );
}
