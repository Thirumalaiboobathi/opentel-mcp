import type { SerializedSpan } from '../../src/types.d.ts';
import { deriveSecurity, hashPrefix, BURST_THRESHOLD, BURST_WINDOW_MS, type IntegrityKind, type PinStatus } from '../data/security';
import { formatAge } from '../data/freshness';
import './ToolHealth.css';
import './SecurityPanel.css';

const KIND_LABEL: Record<IntegrityKind, string> = {
  changed: 'Definition changed',
  pin_mismatch: 'Pin mismatch',
  added: 'Tool added',
  removed: 'Tool removed',
};

const PIN_LABEL: Record<PinStatus, string> = { match: 'Match', mismatch: 'Mismatch', unpinned: 'Unpinned', unknown_tool: 'Unknown tool' };
const PIN_ORDER: PinStatus[] = ['match', 'mismatch', 'unpinned', 'unknown_tool'];

/**
 * The Security panel (ADR 033, opentel-mcp core 0.18.0+). Read-only: no controls, no links, no inputs. Every
 * value comes from span data a server controls, so everything is rendered as React text (never HTML) and hashes
 * are shown as 12-character prefixes. Renders nothing when no span carries a security signal, which also covers
 * older cores. This is detection, not enforcement: it shows what opentel-mcp observed.
 */
export function SecurityPanel({ spans }: { spans: SerializedSpan[] }) {
  const data = deriveSecurity(spans);
  if (!data.any) return null;

  return (
    <section className="health-panel security-panel" aria-label="Security" data-testid="security-panel">
      <h2 className="panel-title">Security</h2>
      <p className="security-note">Signals opentel-mcp observed. Detection, not enforcement: pattern-based checks can miss things and can fire on look-alikes.</p>

      {data.rugPulls.length > 0 && (
        <div data-testid="security-rug-pulls" role="alert" className="security-alert">
          <h3 className="panel-subtitle">Suspected rug pull</h3>
          <p className="security-note">
            A tool definition changed (or stopped matching its pin) and the very next call failed with an argument or unknown-name error. A heuristic signal, not a verdict.
          </p>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Pinned / first seen</th>
                <th scope="col">Observed</th>
                <th scope="col">Failure</th>
                <th scope="col">Pin age</th>
                <th scope="col">When</th>
              </tr>
            </thead>
            <tbody>
              {data.rugPulls.map((r, i) => (
                <tr key={`${r.tool}-${r.atMs}-${i}`} data-testid="rug-pull-row">
                  <td className="mono">
                    <span className="health-grade health-grade-F">{r.tool}</span>
                  </td>
                  <td className="mono">{hashPrefix(r.pinned)}</td>
                  <td className="mono">{hashPrefix(r.observed)}</td>
                  <td className="mono">{r.category ?? '—'}</td>
                  <td className="mono">{r.pinAgeMs === undefined ? '—' : formatAge(r.pinAgeMs)}</td>
                  <td className="mono">{new Date(r.atMs).toLocaleTimeString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.pins.length > 0 && (
        <div data-testid="security-pins">
          <h3 className="panel-subtitle">Calls by pin status</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                {PIN_ORDER.map((k) => (
                  <th key={k} scope="col" className="health-num">
                    {PIN_LABEL[k]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.pins.map((r) => (
                <tr key={r.tool} data-testid={`pin-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  {PIN_ORDER.map((k) => (
                    <td key={k} className="health-num mono">
                      {k === 'mismatch' && r.counts[k] > 0 ? <span className="health-grade health-grade-F">{r.counts[k]}</span> : r.counts[k]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.replicas.length > 0 && (
        <div data-testid="security-replicas">
          <h3 className="panel-subtitle">Definition hash by replica</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Agreement</th>
                <th scope="col">Hash</th>
                <th scope="col">Replicas</th>
              </tr>
            </thead>
            <tbody>
              {data.replicas.flatMap((r) =>
                r.groups.map((g, i) => (
                  <tr key={`${r.tool}-${g.hash}`} data-testid={`replica-row-${r.tool}`}>
                    <td className="mono">{i === 0 ? r.tool : ''}</td>
                    <td>
                      {i === 0 &&
                        (r.disagree ? (
                          <span className="health-grade health-grade-F" data-testid={`replica-disagree-${r.tool}`}>
                            {g.instances.length} agree, {r.groups.slice(1).reduce((n, x) => n + x.instances.length, 0)} differ
                          </span>
                        ) : (
                          `${g.instances.length} agree`
                        ))}
                    </td>
                    <td className="mono">{hashPrefix(g.hash)}</td>
                    <td className="mono">{g.instances.join(', ')}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}

      {data.integrity.length > 0 && (
        <div data-testid="security-integrity">
          <h3 className="panel-subtitle">Tool definitions</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">Tool</th>
                <th scope="col">Before / expected</th>
                <th scope="col">After / actual</th>
                <th scope="col">Pin age</th>
                <th scope="col">When</th>
              </tr>
            </thead>
            <tbody>
              {data.integrity.map((f, i) => (
                <tr key={`${f.kind}-${f.tool}-${f.atMs}-${i}`} data-testid={`integrity-row-${f.kind}`}>
                  <td>
                    {f.kind === 'pin_mismatch' ? <span className="health-grade health-grade-F">{KIND_LABEL[f.kind]}</span> : KIND_LABEL[f.kind]}
                  </td>
                  <td className="mono">{f.tool}</td>
                  <td className="mono">{hashPrefix(f.before)}</td>
                  <td className="mono">{hashPrefix(f.after)}</td>
                  <td className="mono">{f.pinAgeMs === undefined ? '—' : formatAge(f.pinAgeMs)}</td>
                  <td className="mono">{new Date(f.atMs).toLocaleTimeString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.leaks.length > 0 && (
        <div data-testid="security-leaks">
          <h3 className="panel-subtitle">Secret-shaped output</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="health-num">
                  Results
                </th>
                <th scope="col">Types</th>
              </tr>
            </thead>
            <tbody>
              {data.leaks.map((r) => (
                <tr key={r.tool} data-testid={`leak-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="health-num mono">{r.calls}</td>
                  <td className="mono">{r.types.join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.content.length > 0 && (
        <div data-testid="security-content">
          <h3 className="panel-subtitle">PII and suspicious patterns (types and counts only)</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="health-num">
                  Results
                </th>
                <th scope="col" className="health-num">
                  Matches
                </th>
                <th scope="col" className="health-num">
                  Descriptions flagged
                </th>
                <th scope="col">Types</th>
              </tr>
            </thead>
            <tbody>
              {data.content.map((r) => (
                <tr key={r.tool} data-testid={`content-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="health-num mono">{r.results}</td>
                  <td className="health-num mono">{r.matches}</td>
                  <td className="health-num mono">{r.descriptionFlags}</td>
                  <td className="mono">{r.types.join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="security-note">suspicious_pattern means text resembled an instruction aimed at a model. It is a signal, not a verdict.</p>
        </div>
      )}

      {data.auth.length > 0 && (
        <div data-testid="security-auth">
          <h3 className="panel-subtitle">Auth failures</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="health-num">
                  Failures
                </th>
                <th scope="col">Pattern</th>
              </tr>
            </thead>
            <tbody>
              {data.auth.map((r) => (
                <tr key={r.tool} data-testid={`auth-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="health-num mono">{r.failures}</td>
                  <td>
                    {r.burst ? (
                      <span className="health-grade health-grade-F" data-testid={`auth-burst-${r.tool}`}>
                        Burst: {BURST_THRESHOLD}+ within {formatAge(BURST_WINDOW_MS)}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.sensitive.length > 0 && (
        <div data-testid="security-sensitive">
          <h3 className="panel-subtitle">Sensitive tool calls</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="health-num">
                  Success
                </th>
                <th scope="col" className="health-num">
                  Silent failure
                </th>
                <th scope="col" className="health-num">
                  Error
                </th>
              </tr>
            </thead>
            <tbody>
              {data.sensitive.map((r) => (
                <tr key={r.tool} data-testid={`sensitive-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="health-num mono">{r.success}</td>
                  <td className="health-num mono">{r.silentFailure}</td>
                  <td className="health-num mono">{r.error}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.callers.length > 0 && (
        <div data-testid="security-callers">
          <h3 className="panel-subtitle">Sensitive calls by caller (salted hash)</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Caller</th>
                <th scope="col" className="health-num">
                  Calls
                </th>
              </tr>
            </thead>
            <tbody>
              {data.callers.map((r) => (
                <tr key={`${r.tool}-${r.caller}`} data-testid={`caller-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="mono">{r.caller}</td>
                  <td className="health-num mono">{r.calls}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.skew.length > 0 && (
        <div data-testid="security-skew">
          <h3 className="panel-subtitle">Clock skew</h3>
          <table className="health-table">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col" className="health-num">
                  Responses
                </th>
                <th scope="col" className="health-num">
                  Largest lead
                </th>
              </tr>
            </thead>
            <tbody>
              {data.skew.map((r) => (
                <tr key={r.tool} data-testid={`skew-row-${r.tool}`}>
                  <td className="mono">{r.tool}</td>
                  <td className="health-num mono">{r.calls}</td>
                  <td className="health-num mono">{formatAge(r.maxMs)} ahead</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
