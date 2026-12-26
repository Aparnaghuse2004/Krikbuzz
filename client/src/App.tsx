
import { useEffect, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import {
  Activity,
  ArrowUpRight,
  CircleHelp,
  Crown,
  MessageCircle,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Trophy,
  Wifi,
  WifiOff
} from 'lucide-react';
import { useLiveStore, BallEvent } from './store';

const API = import.meta.env.VITE_API_URL || '';
let activeSocket: Socket | null = null;

type Match = {
  id: string;
  name: string;
  status: string;
  currentInnings: number;
  battingTeam: string;
  bowlingTeam: string;
  totalRuns: number;
  totalWickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  recentBalls: BallEvent[];
};

type User = {
  id: string;
  name: string;
  email: string;
  role: string;
};

async function request(path: string, opts: RequestInit = {}) {
  const token = localStorage.getItem('krikbuzz:token');

  const r = await fetch(`${API}${path}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...opts.headers
    }
  });

  const j = await r.json();

  if (!r.ok) {
    throw new Error(j.error || 'Request failed');
  }

  return j;
}

export default function App() {
  const [match, setMatch] = useState<Match | null>(null);

  const [user, setUser] = useState<User | null>(() => {
    try {
      return JSON.parse(localStorage.getItem('krikbuzz:user') || 'null');
    } catch {
      return null;
    }
  });

  const [page, setPage] = useState('live');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tokenChanged, setTokenChanged] = useState(0);

  const live = useLiveStore();

  // Fetch available matches
  useEffect(() => {
    request('/api/matches')
      .then((ms: Match[]) => {
        const m = ms.find(x => x.id === 'demo');
        if (m) setMatch(m);
      })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  // Live connection and reliable history recovery
  useEffect(() => {
    if (!match) return;

    const local = Number(
      localStorage.getItem(`krikbuzz:${match.id}:seq`) || 0
    );

    const since = Math.max(local, live.seq);

    let socket: Socket;
    let alive = true;

    // Shared promise prevents overlapping recovery requests
    let recovery: Promise<void> | null = null;

    async function recover(): Promise<void> {
      if (recovery) {
        return recovery;
      }

      recovery = (async () => {
        while (true) {
          const cursor = useLiveStore.getState().seq;

          const data = await request(
            `/api/matches/${match!.id}/balls?since=${cursor}&limit=500`
          );

          useLiveStore.getState().setHistory(data.balls);

          // Stop when the server has no more history to send
          if (!data.hasMore) {
            break;
          }

          // Prevent an infinite loop if history cannot advance
          const next = useLiveStore.getState().seq;

          if (next <= cursor) {
            throw new Error('Match history recovery made no progress');
          }
        }
      })();

      try {
        await recovery;
      } finally {
        recovery = null;
      }
    }

    socket = io(API, {
      path: '/ws',
      query: {
        matchId: match.id,
        since: String(since)
      },
      auth: {
        token: localStorage.getItem('krikbuzz:token') || undefined
      },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 8000,
      randomizationFactor: 0.5
    });

    activeSocket = socket;

    socket.on('connect', () => {
      if (alive) {
        useLiveStore.getState().setConnected(true);
      }

      // Catch up on deliveries missed while disconnected
      void recover().catch(e => setError(e.message));
    });

    socket.on('disconnect', () => {
      useLiveStore.getState().setConnected(false);
    });

    socket.on('ball', (b: BallEvent) => {
      const current = useLiveStore.getState().seq;

      // A sequence gap means one or more deliveries were missed
      if (b.seq > current + 1) {
        void recover()
          .then(() => {
            // Apply only if recovery did not already include this event
            useLiveStore.getState().apply(b);
          })
          .catch(e => setError(e.message));

        return;
      }

      // Store handles duplicate and out-of-order sequence protection
      useLiveStore.getState().apply(b);
    });

    socket.on('commentary', c => {
      useLiveStore.getState().setCommentary(c);
    });

    socket.on('chat', m => {
      window.dispatchEvent(
        new CustomEvent('krikbuzz:chat', { detail: m })
      );
    });

    socket.on('connect_error', () => {
      useLiveStore.getState().setConnected(false);
    });

    return () => {
      alive = false;
      socket.disconnect();

      if (activeSocket === socket) {
        activeSocket = null;
      }
    };
  }, [match?.id, tokenChanged]);

  if (loading) {
    return (
      <main className="center">
        <div className="loader" />
        <span>Connecting to the match centre…</span>
      </main>
    );
  }

  if (error && !match) {
    return (
      <main className="center">
        <p>{error}</p>
        <button onClick={() => location.reload()}>
          Retry connection
        </button>
      </main>
    );
  }

  const score = live.score || {
    runs: match?.totalRuns || 0,
    wickets: match?.totalWickets || 0,
    overs: match?.overs || '0.0',
    runRate: match?.runRate || 0
  };

  const inningsId =
    live.balls.at(-1)?.innings ?? match?.currentInnings ?? 1;

  const innings = (inningsId - 1) % 2 + 1;

  async function authSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();

    const fd = new FormData(e.currentTarget);

    const path =
      fd.get('mode') === 'signup'
        ? '/api/auth/signup'
        : '/api/auth/login';

    try {
      const result = await request(path, {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          email: fd.get('email'),
          password: fd.get('password')
        })
      });

      localStorage.setItem('krikbuzz:token', result.token);
      localStorage.setItem('krikbuzz:user', JSON.stringify(result.user));

      setUser(result.user);
      setTokenChanged(x => x + 1);
      setPage('live');
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" onClick={() => setPage('live')}>
          <span className="brand-mark">K</span>
          <span>
            KRIKBUZZ
            <span className="brand-sub">LIVE MATCH CENTRE</span>
          </span>
        </a>

        <div className="side-label">MATCHDAY</div>

        <nav>
          {[
            ['live', Radio, 'Live centre'],
            ['predictions', Activity, 'Predictions'],
            ['chat', MessageCircle, 'Fan chat'],
            ['ask', CircleHelp, 'Ask the match'],
            ['leaderboard', Trophy, 'Leaderboard']
          ].map(([id, Icon, label]: any) => (
            <button
              key={id}
              className={`nav-item ${page === id ? 'active' : ''}`}
              onClick={() => setPage(id)}
            >
              <Icon size={18} />
              {label}
              {id === 'live' && <i />}
            </button>
          ))}
        </nav>

        <div className="side-bottom">
          <div className="season-card">
            <div className="season-icon">
              <Crown size={17} />
            </div>
            <b>Made for the moment</b>
            <span>Every ball. Every fan. Together.</span>
          </div>

          <div className="profile">
            {user ? (
              <>
                <div className="avatar">
                  {user.name[0]?.toUpperCase()}
                </div>

                <div className="profile-text">
                  <b>{user.name}</b>
                  <span>
                    {user.role === 'ADMIN'
                      ? 'Administrator'
                      : 'Fan account'}
                  </span>
                </div>

                <button
                  className="logout"
                  onClick={() => {
                    localStorage.removeItem('krikbuzz:token');
                    localStorage.removeItem('krikbuzz:user');
                    setUser(null);
                    setTokenChanged(x => x + 1);
                  }}
                >
                  ↗
                </button>
              </>
            ) : (
              <button
                className="signin"
                onClick={() => setPage('auth')}
              >
                Sign in <ArrowUpRight size={14} />
              </button>
            )}
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="mobile-brand">
            <span className="brand-mark">K</span> KRIKBUZZ
          </div>

          <div className="crumb">
            MATCH CENTRE <span>/</span> T20 SERIES <span>/</span>{' '}
            {match?.id.toUpperCase()}
          </div>

          <div className={`connection ${live.connected ? 'online' : 'offline'}`}>
            {live.connected ? <Wifi size={14} /> : <WifiOff size={14} />}
            {live.connected ? 'LIVE SYNC' : 'RECONNECTING'}
          </div>
        </header>

        <div className="content">
          <section className="heading-row">
            <div>
              <div className="eyebrow">
                <span className="pulse" />
                LIVE MATCH <span className="dot-sep">·</span> MATCH 01
              </div>

              <h1>{match?.name || 'Krikbuzz Live'}</h1>

              <p className="subheading">
                Follow the match as it happens, one delivery at a time.
              </p>
            </div>

            <div className="match-date">
              <span>IN PROGRESS</span>
              <b>20 OVER MATCH</b>
            </div>
          </section>

          <section className="score-hero">
            <div className="hero-top">
              <div>
                <span className="hero-kicker">
                  CURRENT INNINGS <span>0{innings}</span>
                </span>

                <h2>
                  {match?.battingTeam || 'Mumbai Mariners'}{' '}
                  <span>batting</span>
                </h2>
              </div>

              <div className="live-pill">
                <span /> LIVE
              </div>
            </div>

            <div className="scoreline">
              <div className="score-big">
                {score.runs}
                <span>/</span>
                {score.wickets}
              </div>

              <div className="score-meta">
                <div>
                  <span>OVERS</span>
                  <b>{score.overs}</b>
                </div>

                <div>
                  <span>RUN RATE</span>
                  <b>{score.runRate.toFixed(2)}</b>
                </div>

                <div>
                  <span>INNINGS</span>
                  <b>{innings === 1 ? '1st' : '2nd'}</b>
                </div>
              </div>
            </div>

            <div className="score-footer">
              <span>
                <span className="team-dot green" /> {match?.battingTeam}
              </span>

              <span className="versus">VS</span>

              <span>
                <span className="team-dot gray" /> {match?.bowlingTeam}
              </span>

              <span className="secure">
                <ShieldCheck size={14} /> Official match feed
              </span>
            </div>

            <div className="hero-glow" />
          </section>

          <section className="stats-row">
            <div className="stat-card">
              <span className="stat-label">CURRENT OVER</span>
              <b>
                {live.balls.length
                  ? Math.floor(Number(score.overs.split('.')[0]) || 0) + 1
                  : 1}
                <small> / 20</small>
              </b>
              <span className="stat-foot">
                {score.overs} overs completed
              </span>
            </div>

            <div className="stat-card">
              <span className="stat-label">BOUNDARIES</span>
              <b>
                {live.balls.filter(
                  b => b.runs === 4 || b.runs === 6
                ).length}
                <small> this session</small>
              </b>
              <span className="stat-foot">Fours & sixes</span>
            </div>

            <div className="stat-card">
              <span className="stat-label">LAST DELIVERY</span>
              <b>
                {live.balls.at(-1)?.isWicket
                  ? 'WICKET'
                  : `${live.balls.at(-1)?.totalRuns ?? '—'} run${
                      live.balls.at(-1)?.totalRuns === 1 ? '' : 's'
                    }`}
              </b>
              <span className="stat-foot">
                {live.balls.at(-1)
                  ? (() => {
                      const lastBall = live.balls.at(-1)!;
                      return `Ball ${lastBall.overNumber + 1}.${lastBall.ballNumber}`;
                    })()
                  : 'Waiting for first ball'}
              </span>
            </div>
          </section>

          <div className="section-heading">
            <div>
              <span className="section-icon">
                <Activity size={17} />
              </span>
              <div>
                <h3>Ball by ball</h3>
                <p>Live delivery feed with AI or clearly marked fallback commentary</p>
              </div>
            </div>

            <span className="event-count">
              {live.balls.length} RECENT EVENTS
            </span>
          </div>

          <section className="feed-card">
            <div className="feed-header">
              <span>DELIVERY</span>
              <span>COMMENTARY</span>
              <span>OUTCOME</span>
            </div>

            {[...live.balls]
              .reverse()
              .slice(0, 9)
              .map(b => (
                <div
                  className={`feed-row ${b.isWicket ? 'wicket' : ''}`}
                  key={b.seq}
                >
                  <span className="delivery-no">
                    {b.overNumber + 1}.{b.ballNumber}
                    <small> · {b.bowler}</small>
                  </span>

                  <span className="commentary">
                    {live.commentary[b.seq] || 'Commentary arriving…'}
                  </span>

                  <span
                    className={`outcome ${
                      b.isWicket
                        ? 'out-wicket'
                        : b.totalRuns === 4 || b.totalRuns === 6
                          ? 'out-boundary'
                          : ''
                    }`}
                  >
                    {b.isWicket
                      ? 'W'
                      : b.totalRuns === 0
                        ? '•'
                        : `+${b.totalRuns}`}
                  </span>
                </div>
              ))}

            {!live.balls.length && (
              <div className="empty">
                {live.connected
                  ? 'Waiting for the next delivery…'
                  : 'Restoring live connection and match events…'}
              </div>
            )}
          </section>

          {page !== 'live' && (
            <section className="tool-panel">
              <div className="section-heading">
                <div>
                  <span className="section-icon">
                    <Sparkles size={17} />
                  </span>

                  <div>
                    <h3>
                      {page === 'predictions'
                        ? 'Over predictions'
                        : page === 'chat'
                          ? 'Fan chat'
                          : page === 'ask'
                            ? 'Ask the match'
                            : page === 'leaderboard'
                              ? 'Leaderboard'
                              : 'Account access'}
                    </h3>

                    <p>
                      {page === 'predictions'
                        ? 'Pick how many runs come in the next over.'
                        : page === 'chat'
                          ? 'Share the moment with the stands.'
                          : page === 'ask'
                            ? 'Get answers grounded in this match data.'
                            : page === 'leaderboard'
                              ? 'The fans leading the prediction game.'
                              : 'Join the live conversation.'}
                    </p>
                  </div>
                </div>
              </div>

              {page === 'auth' ? (
                <form className="tool-form" onSubmit={authSubmit}>
                  <select name="mode">
                    <option value="login">Sign in</option>
                    <option value="signup">Create account</option>
                  </select>

                  <input
                    name="name"
                    placeholder="Name (signup only)"
                  />

                  <input
                    name="email"
                    type="email"
                    placeholder="Email"
                    required
                  />

                  <input
                    name="password"
                    type="password"
                    placeholder="Password (8+ characters)"
                    minLength={8}
                    required
                  />

                  <button className="primary">
                    Continue <ArrowUpRight size={15} />
                  </button>
                </form>
              ) : user ? (
                <Tool
                  page={page}
                  matchId={match?.id || 'demo'}
                  innings={inningsId}
                  user={user}
                />
              ) : (
                <div className="signin-prompt">
                  <span>
                    Sign in to make predictions, chat, and ask questions.
                  </span>

                  <button
                    className="primary"
                    onClick={() => setPage('auth')}
                  >
                    Sign in <ArrowUpRight size={15} />
                  </button>
                </div>
              )}

              {error && page !== 'live' && (
                <p className="error-text">{error}</p>
              )}
            </section>
          )}

          <footer>
            <span>© KRIKBUZZ LIVE</span>
            <span>
              BUILT FOR EVERY BALL <span className="footer-dot">●</span>
            </span>
          </footer>
        </div>
      </main>
    </div>
  );
}

function Tool({
  page,
  matchId,
  innings,
  user
}: {
  page: string;
  matchId: string;
  innings: number;
  user: User;
}) {
  const [value, setValue] = useState('');
  const [output, setOutput] = useState('');
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<any[]>([]);

  async function load() {
    if (page === 'leaderboard') {
      setItems(await request(`/api/matches/${matchId}/leaderboard`));
    }

    if (page === 'chat') {
      const data = await request(`/api/matches/${matchId}/chat`);
      setItems(data.messages);
    }
  }

  useEffect(() => {
    void load().catch(e => setOutput(e.message));

    if (page === 'chat') {
      const onChat = (e: Event) => {
        const m = (e as CustomEvent).detail;

        setItems(x =>
          x.some(i => i.id === m.id) ? x : [...x, m].slice(-20)
        );
      };

      window.addEventListener('krikbuzz:chat', onChat);

      return () => {
        window.removeEventListener('krikbuzz:chat', onChat);
      };
    }
  }, [page]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);

    try {
      if (page === 'ask') {
        const r = await request(`/api/matches/${matchId}/ask`, {
          method: 'POST',
          body: JSON.stringify({ question: value })
        });

        setOutput(r.answer);
      } else if (page === 'chat') {
        const r = await request(`/api/matches/${matchId}/chat`, {
          method: 'POST',
          body: JSON.stringify({ text: value })
        });

        setItems(x =>
          x.some(i => i.id === r.id) ? x : [...x, r].slice(-20)
        );
        setOutput('Message sent.');
      } else {
        const overs = Number(
          useLiveStore.getState().score?.overs || '0.0'
        );

        const legal =
          Math.floor(overs) * 6 +
          Number(String(overs).split('.')[1] || 0);

        const over =
          legal === 0 ? 1 : Math.floor((legal - 1) / 6) + 2;

        const r = await request(
          `/api/matches/${matchId}/predictions`,
          {
            method: 'POST',
            body: JSON.stringify({
              innings,
              over,
              bucket: value
            })
          }
        );

        setOutput(`Prediction submitted: ${r.bucket}`);
      }

      setValue('');
    } catch (err) {
      setOutput((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (page === 'leaderboard') {
    return (
      <div className="tool-list">
        {items.map((r, i) => (
          <div className="leader-row" key={r.user?.id || i}>
            <b className="leader-rank">
              {String(r.rank).padStart(2, '0')}
            </b>
            <span>{r.user?.name || 'Fan'}</span>
            <strong>{r.points} pts</strong>
          </div>
        ))}

        {!items.length && (
          <p className="muted">
            Predictions are scored when an over completes.
          </p>
        )}
      </div>
    );
  }

  if (page === 'predictions') {
    return (
      <form className="tool-form" onSubmit={send}>
        <label>Runs in the next over</label>

        <div className="bucket-row">
          {['0-5', '6-10', '11+'].map(x => (
            <button
              type="button"
              onClick={() => setValue(x)}
              className={value === x ? 'selected' : ''}
              aria-pressed={value === x}
              key={x}
            >
              {x}
              <small>runs</small>
            </button>
          ))}
        </div>

        <button className="primary" disabled={!value || busy}>
          Lock prediction <ArrowUpRight size={15} />
        </button>

        {output && <p className="muted">{output}</p>}
      </form>
    );
  }

  return (
    <>
      <form className="tool-form inline" onSubmit={send}>
        <input
          aria-label={page === 'ask' ? 'Ask a question about the match' : 'Write a chat message'}
          value={value}
          onChange={e => setValue(e.target.value)}
          placeholder={
            page === 'ask'
              ? 'Ask about the match…'
              : 'Say something to the fans…'
          }
          maxLength={page === 'chat' ? 500 : 300}
        />

        <button className="primary" aria-label={page === 'chat' ? 'Send chat message' : 'Ask the match'} disabled={busy || !value}>
          {page === 'chat' ? <Send size={16} /> : <CircleHelp size={16} />}
        </button>
      </form>

      {page === 'ask' && output && (
        <div className="answer" aria-live="polite">
          <Sparkles size={16} />
          <span>{output}</span>
        </div>
      )}

      {page === 'chat' && (
        <div className="tool-list">
          {output && <p className="muted" role="status">{output}</p>}
          {items.map(i => (
            <div className="chat-row" key={i.id}>
              <span className="avatar small">
                {i.user?.name?.[0] || user.name[0]}
              </span>

              <div>
                <b>{i.user?.name || user.name}</b>
                <p>{i.text}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
