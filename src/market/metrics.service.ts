import { Injectable } from '@nestjs/common';

/**
 * In-memory Prometheus metrics registry.
 *
 * Counters are incremented via `inc(name, by)` (default `by` is 1) and
 * rendered in the Prometheus 0.0.4 text exposition format.
 */
@Injectable()
export class MetricsService {
  private readonly counters = new Map<string, number>();
  private readonly help = new Map<string, string>();

  inc(name: string, by = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }

  recordSettle(outcome: 'success' | 'failure'): void {
    this.help.set('polaris_settle', 'Markets successfully settled');
    this.inc(`polaris_settle_total{outcome="${outcome}"}`);
  }

  recordRpcRetry(label: string, contractId: string): void {
    this.help.set('polaris_rpc_retry', 'RPC retries');
    this.inc(`polaris_rpc_retry_total{label="${label}",contract_id="${contractId}"}`);
  }

  recordRelaySubmit(outcome: 'success' | 'failure'): void {
    this.help.set('polaris_relay_submit', 'Relay submissions');
    this.inc(`polaris_relay_submit_total{outcome="${outcome}"}`);
  }

  renderText(gauges: Record<string, number> = {}): string {
    const lines: string[] = [];
    for (const [name, help] of this.help) {
      lines.push(`# HELP ${name}_total ${help}`);
      lines.push(`# TYPE ${name}_total counter`);
    }
    for (const [name, value] of this.counters) {
      lines.push(`${name} ${value}`);
    }
    for (const [name, value] of Object.entries(gauges)) {
      lines.push(`${name} ${value}`);
    }
    return lines.join('\n') + '\n';
  }
}
