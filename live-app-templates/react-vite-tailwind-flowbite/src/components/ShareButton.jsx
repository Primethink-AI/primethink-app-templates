import { useEffect, useState } from 'react';
import { hasShareDialog, maySharePeople } from '../lib/pt-share.js';

/**
 * Opens PrimeThink's share dialog. Renders nothing for visitors, for members whose
 * role may not invite, and where PrimeThink has no share dialog.
 *
 * Colour comes from the --pt-* variables in index.css, like Table and Modal. Pass
 * `className` to place it; the default pins it to the top right corner.
 */
export default function ShareButton({ className = 'fixed top-3 right-3 z-40', children = 'Share', ...rest }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const pt = window.pt;
    if (!hasShareDialog(pt)) return undefined;
    let mounted = true;
    pt.getAccess()
      .then((access) => {
        if (mounted && maySharePeople(access)) setVisible(true);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  if (!visible) return null;
  return (
    <button
      type="button"
      {...rest}
      onClick={() => window.pt.share.openDialog()}
      className={`rounded-lg border border-[var(--pt-hairline)] bg-[var(--pt-surface)] px-3 py-1.5 text-sm font-medium text-[var(--pt-on-surface)] hover:bg-[var(--pt-hover)] focus:outline-hidden focus:ring-2 focus:ring-[var(--pt-focus)] ${className}`}
    >
      {children}
    </button>
  );
}
