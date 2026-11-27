
import { useT } from "@/lib/i18n";
import { useState } from 'react';

export function ImageGenerationSettings() {
  const t = useT();
  const [provider, setProvider] = useState('Magpie (codex/gpt-image-2)');
  const status = t("imageSettings.active");

  return (
    <div className="p-4 border rounded-lg bg-gray-50">
      <h3 className="text-lg font-semibold mb-2">{t("imageSettings.title")}</h3>
      <div className="space-y-4">
        <div>
          <label className="block text-sm font-medium">{t("imageSettings.provider")}</label>
          <select value={provider} onChange={(e) => setProvider(e.target.value)} className="w-full p-2 border rounded">
            <option>Magpie (codex/gpt-image-2)</option>
            <option>ai-studio (gemini-3.1-flash-image)</option>
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium">{t("imageSettings.status")}</label>
          <div className="text-sm text-green-600 font-mono">{status}</div>
        </div>
        <p className="text-xs text-gray-500 italic">{t("imageSettings.note")}</p>
      </div>
    </div>
  );
}
