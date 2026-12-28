// WalletConnect's relay, in memory: what a test's clients connect to instead of wss://relay.walletconnect.org. It keeps
// a message until someone subscribes to its topic and never reads one, as the real relay can't: the two clients encrypt
// them. Set the class it returns as the global WebSocket before WalletConnect's code loads, which picks its socket then.

type Params = Record<string, string> & { topics: string[] };
type Message = { topic: string; message: string; from: unknown };

export function inMemoryRelay() {
  const topics = new Map<string, Map<RelaySocket, string>>();
  let waiting: Message[] = [];
  let ids = 0;

  class RelaySocket {
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number; reason: string }) => void;
    onerror?: (event: unknown) => void;

    constructor() {
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 0);
    }

    /** In Node, WalletConnect listens for the relay's pings too. This one sends none. */
    on() {}

    send(text: string) {
      const { id, method, params } = JSON.parse(text) as { id: number; method?: string; params: Params };
      if (!method) return; // a client's acknowledgement
      this.receive({ id, result: answer(this, method, params) });
    }

    close() {
      this.readyState = 3;
      for (const subscribers of topics.values()) subscribers.delete(this);
      this.onclose?.({ code: 1000, reason: "" });
    }

    receive(frame: object) {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...frame }) }), 0);
    }
  }

  function publish(message: Message) {
    const to = [...(topics.get(message.topic) ?? [])].filter(([socket]) => socket !== message.from);
    if (to.length === 0) waiting.push(message);
    for (const [socket, id] of to) {
      const data = { topic: message.topic, message: message.message, publishedAt: Date.now() };
      socket.receive({ id: ++ids, method: "irn_subscription", params: { id, data } });
    }
  }

  function subscribe(socket: RelaySocket, topic: string): string {
    const id = `subscription-${++ids}`;
    topics.set(topic, (topics.get(topic) ?? new Map<RelaySocket, string>()).set(socket, id));
    const held = waiting.filter((m) => m.topic === topic);
    waiting = waiting.filter((m) => m.topic !== topic);
    held.forEach(publish);
    return id;
  }

  // The relay's own methods, and the two that sign-client 2.21.8 publishes a proposal and an approval with: the relay
  // subscribes the sender to the topic it will be answered on.
  function answer(socket: RelaySocket, method: string, params: Params): unknown {
    switch (method) {
      case "irn_subscribe":
        return subscribe(socket, params.topic);
      case "irn_batchSubscribe":
        return params.topics.map((topic) => subscribe(socket, topic));
      case "irn_batchFetchMessages":
        return { messages: [], hasMore: false };
      case "irn_publish":
        publish({ topic: params.topic, message: params.message, from: socket });
        return true;
      case "wc_proposeSession":
        subscribe(socket, params.pairingTopic);
        publish({ topic: params.pairingTopic, message: params.sessionProposal, from: socket });
        return true;
      case "wc_approveSession":
        subscribe(socket, params.sessionTopic);
        publish({ topic: params.pairingTopic, message: params.sessionProposalResponse, from: socket });
        publish({ topic: params.sessionTopic, message: params.sessionSettlementRequest, from: socket });
        return true;
      default:
        return true;
    }
  }

  return RelaySocket;
}
