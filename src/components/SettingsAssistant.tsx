// The assistant: which model it talks to, what it may do, and the key it uses. The settings
// themselves belong to the assistant; this puts them on the page.

import { AssistantSettings } from './AgentSettings';
import { Group } from './forms';

export function SettingsAssistant() {
  return (
    <Group title="Assistant" hint="The model it talks to, and what it may do. The assistant runs in its own process; if it stops, the notebook keeps working." heading="h1">
      <div className="pform assistant">
        <AssistantSettings />
      </div>
    </Group>
  );
}
