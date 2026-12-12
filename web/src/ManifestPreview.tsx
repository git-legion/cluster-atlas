import { useMemo, useState } from 'react';
import { Copy, Download } from 'lucide-react';
import { stringify } from 'yaml';
import { safeManifest, type Resource } from './model';

type Format = 'yaml' | 'json';

export function formatManifest(resource: Resource, format: Format) {
  const obj = safeManifest(resource);
  return format === 'yaml'
    ? stringify(obj, { lineWidth: 0, aliasDuplicateObjects: false })
    : JSON.stringify(obj, null, 2) + '\n';
}

export function ManifestPreview({ resource }: { resource: Resource }) {
  const [format, setFormat] = useState<Format>('yaml');
  const [message, setMessage] = useState('');
  const content = useMemo(() => formatManifest(resource, format), [resource, format]);
  const filename = [resource.namespace, resource.kind.toLowerCase(), resource.name]
    .filter(Boolean).join('-').replace(/[^a-z0-9._-]/gi, '_') + '.' + format;
  const copy = async () => {
    try { await navigator.clipboard.writeText(content); setMessage('Copied to clipboard.'); }
    catch { setMessage('Clipboard unavailable. Select the text below or download the file.'); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([content], {type: `application/${format}`}));
    const link = document.createElement('a');
    link.href = url; link.download = filename; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <div className="manifest">
    <div className="manifest-tools" role="group" aria-label="Manifest format and actions">
      {(['yaml','json'] as const).map(f=><button key={f} aria-pressed={format===f} onClick={()=>{setFormat(f);setMessage('');}}>{f.toUpperCase()}</button>)}
      <button onClick={copy} aria-label={`Copy ${format.toUpperCase()} manifest`} title="Copy manifest"><Copy/></button>
      <button onClick={download} aria-label={`Download ${format.toUpperCase()} manifest`} title="Download manifest"><Download/></button>
    </div>
    <p>Projected manifest. Sensitive and uncollected fields are omitted or redacted; this is not a deployment backup.</p>
    {message && <p role="status">{message}</p>}
    <pre tabIndex={0} aria-label={`${resource.kind} manifest in ${format.toUpperCase()}`}>{content}</pre>
  </div>;
}
