import { PublicBar } from '../components/NavBar';
import type { Site } from '../lib/api';
import { useApi } from '../lib/useApi';
import { Dashboard } from './Dashboard';

function LinkOff({ message }: { message: string }) {
  return (
    <div className="mx-auto max-w-md px-4 py-24 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">{message}</h1>
      <p className="mt-3 text-stone-600">Ask whoever sent you the link for a new one.</p>
      <a href="/" className="btn mt-6 inline-flex">
        Log in
      </a>
    </div>
  );
}

/** A dashboard opened with a private share link (/share/<key>). */
export function Shared({ shareKey }: { shareKey: string }) {
  const { data: site, error } = useApi<Site>(`/api/share/${shareKey}`);
  if (error) return <LinkOff message={error} />;
  if (!site) return null;
  return <Dashboard siteId={site.id} shared={site} header={<PublicBar label="Shared dashboard" />} />;
}
