import { Component, type ReactNode } from 'react';

/** Keeps one panel's render error from blanking the whole dashboard. */
export class ErrorBoundary extends Component<{ label: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error(`[${this.props.label}]`, error); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="m-3 rounded-lg border border-st-failed/40 bg-st-failed/10 p-3 text-[12px] text-ink-muted">
        <div className="mb-1 font-bold text-st-failed">{this.props.label} failed to render</div>
        <div className="mb-2 break-words">{this.state.error.message}</div>
        <button className="rounded-md bg-chip px-2 py-1 text-ink hover:bg-chip-strong" onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}
