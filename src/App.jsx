import { useEffect, useMemo, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ApiError, api } from './api.js';
import { decryptClipboardText, encryptClipboardText, randomId } from './crypto.js';
import { browserLocale, createTranslator } from './i18n.js';

const SESSION_KEY = 'cloud-clipboard:room';
const MAX_PLAINTEXT_BYTES = 64 * 1024;

function readSession() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(SESSION_KEY));
    return parsed?.roomId && parsed?.roomKey && parsed?.credential ? parsed : null;
  } catch {
    return null;
  }
}

function writeSession(room) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(room));
}

function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
}

function inviteLink(roomKey) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('roomKey', roomKey);
  return url.toString();
}

function formatTime(timestamp, locale) {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' }).format(timestamp);
}

function secondsRemaining(expiresAt) {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}

function expiryLabel(expiresAt, t) {
  const seconds = secondsRemaining(expiresAt);
  if (seconds >= 60) return t('minutes', { count: Math.ceil(seconds / 60) });
  return t('seconds', { count: seconds });
}

function confirmationCode(roomId) {
  if (!roomId || roomId.length < 8) return '----';
  return `${roomId.slice(0, 4).toUpperCase()}-${roomId.slice(4, 8).toUpperCase()}`;
}

function initialTheme() {
  try {
    const saved = localStorage.getItem('cloud-clipboard:theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function compactError(error, t) {
  if (error instanceof ApiError) return error.message;
  return t('errorNetwork');
}

export default function App() {
  const [locale] = useState(browserLocale);
  const t = useMemo(() => createTranslator(locale), [locale]);
  const [theme, setTheme] = useState(initialTheme);
  const [view, setView] = useState('loading');
  const [room, setRoom] = useState(null);
  const [cards, setCards] = useState([]);
  const [draft, setDraft] = useState('');
  const [password, setPassword] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const initialized = useRef(false);
  const seenMessages = useRef(new Set());

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = t('appName');
  }, [locale, t]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    localStorage.setItem('cloud-clipboard:theme', theme);
  }, [theme]);

  function showNotice(message) {
    setNotice(message);
  }

  function endRoom(message) {
    clearSession();
    setRoom(null);
    setCards([]);
    setView('ended');
    showNotice(message);
  }

  async function establishRoom() {
    const urlRoomKey = new URLSearchParams(window.location.search).get('roomKey');
    const stored = readSession();

    if (urlRoomKey && (!stored || stored.roomKey !== urlRoomKey)) {
      try {
        const joining = await api.requestJoin(urlRoomKey);
        const peer = {
          roomId: joining.roomId,
          roomKey: urlRoomKey,
          credential: joining.peerCredential,
          role: 'peer',
          expiresAt: joining.expiresAt,
        };
        writeSession(peer);
        window.history.replaceState({}, '', window.location.pathname);
        setRoom(peer);
        setView('active');
      } catch (error) {
        if (error instanceof ApiError && [404, 409, 410].includes(error.status)) {
          setView('rejected');
          showNotice(t('noticeInvitationUnavailable'));
          return;
        }
        throw error;
      }
      return;
    }

    if (stored) {
      setRoom(stored);
      const status = await api.status(stored.roomId, stored.credential);
      const restored = { ...stored, expiresAt: status.expiresAt };
      writeSession(restored);
      setRoom(restored);
      setView(status.status === 'paired' ? 'active' : 'lobby');
      return;
    }

    const created = await api.createRoom();
    const owner = {
      roomId: created.roomId,
      roomKey: created.roomKey,
      credential: created.ownerCredential,
      role: 'owner',
      expiresAt: created.expiresAt,
    };
    writeSession(owner);
    setRoom(owner);
    setView('lobby');
  }

  async function bootstrap() {
    if (initialized.current) return;
    initialized.current = true;
    try {
      const config = await api.config();
      if (config.passwordRequired && !config.authenticated) {
        setView('password');
        return;
      }
      await establishRoom();
    } catch (error) {
      initialized.current = false;
      setView('error');
      showNotice(compactError(error, t));
    }
  }

  useEffect(() => {
    bootstrap();
  }, []);

  useEffect(() => {
    if (!room || !['lobby', 'active'].includes(view)) return undefined;
    let stopped = false;

    const processMessages = async (currentRoom) => {
      const response = await api.messages(currentRoom.roomId, currentRoom.credential);
      for (const message of response.messages) {
        if (!seenMessages.current.has(message.key)) {
          let text;
          try {
            text = await decryptClipboardText({ roomKey: currentRoom.roomKey, roomId: currentRoom.roomId, message });
          } catch {
            showNotice(t('noticeInvalidMessage'));
            continue;
          }
          if (stopped) return;
          seenMessages.current.add(message.key);
          setCards((current) => [
            { id: message.id, sender: message.sender, text, createdAt: message.createdAt },
            ...current,
          ]);
        }
        const acknowledged = await api.acknowledge(currentRoom.roomId, currentRoom.credential, message.key);
        if (acknowledged?.expiresAt && !stopped) {
          const refreshed = { ...currentRoom, expiresAt: acknowledged.expiresAt };
          writeSession(refreshed);
          setRoom(refreshed);
        }
      }
    };

    const tick = async () => {
      try {
        const status = await api.status(room.roomId, room.credential);
        if (stopped) return;
        const refreshed = { ...room, expiresAt: status.expiresAt };
        writeSession(refreshed);
        setRoom(refreshed);
        if (status.status === 'paired') {
          setView('active');
          await processMessages(refreshed);
        } else {
          setView('lobby');
        }
      } catch (error) {
        if (stopped) return;
        if (error instanceof ApiError && [404, 410].includes(error.status)) {
          endRoom(t('noticeRoomEnded'));
        }
      }
    };

    tick();
    const timer = window.setInterval(tick, 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [room?.roomId, room?.credential, room?.role, view]);

  async function submitPassword(event) {
    event.preventDefault();
    setBusy(true);
    try {
      await api.login(password);
      setPassword('');
      initialized.current = false;
      await bootstrap();
    } catch (error) {
      showNotice(compactError(error, t));
    } finally {
      setBusy(false);
    }
  }

  async function copyInvite() {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(inviteLink(room.roomKey));
      showNotice(t('noticeCopiedLink'));
    } catch {
      showNotice(t('noticeCopyFailed'));
    }
  }

  async function sendClipboard() {
    if (!room || view !== 'active') return;
    setBusy(true);
    try {
      let text = draft;
      if (text.length === 0) {
        if (!navigator.clipboard?.readText) throw new Error(t('errorClipboardUnsupported'));
        text = await navigator.clipboard.readText();
      }
      if (!text) throw new Error(t('errorClipboardEmpty'));
      if (new TextEncoder().encode(text).byteLength > MAX_PLAINTEXT_BYTES) {
        throw new Error(t('errorTextTooLarge'));
      }

      const id = randomId();
      const encrypted = await encryptClipboardText({
        roomKey: room.roomKey,
        roomId: room.roomId,
        messageId: id,
        sender: room.role,
        text,
      });
      const sent = await api.sendMessage(room.roomId, room.credential, encrypted);
      setCards((current) => [{ id, sender: room.role, text, createdAt: sent.createdAt }, ...current]);
      setDraft('');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : compactError(error, t));
    } finally {
      setBusy(false);
    }
  }

  async function copyCard(text) {
    try {
      await navigator.clipboard.writeText(text);
      showNotice(t('noticeClipboardCopied'));
    } catch {
      showNotice(t('noticeClipboardCopyFailed'));
    }
  }

  async function destroyRoom() {
    if (!room || !window.confirm(t('confirmDestroy'))) return;
    setBusy(true);
    try {
      await api.destroy(room.roomId, room.credential);
      endRoom(t('noticeRoomDestroyed'));
    } catch (error) {
      showNotice(compactError(error, t));
    } finally {
      setBusy(false);
    }
  }

  const invitation = room ? inviteLink(room.roomKey) : '';
  const roomConfirmationCode = room ? confirmationCode(room.roomId) : '';

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" onClick={(event) => event.preventDefault()}>
          {t('appName')}
        </a>
        <div className="header-actions">
          <button
            className="theme-toggle"
            type="button"
            aria-label={theme === 'dark' ? t('switchToLight') : t('switchToDark')}
            aria-pressed={theme === 'dark'}
            title={theme === 'dark' ? t('switchToLight') : t('switchToDark')}
            onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
          >
            <span aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>
          </button>
          {room && ['lobby', 'active'].includes(view) && (
            <span className="status-pill">{view === 'active' ? t('statusVerification', { code: roomConfirmationCode }) : t('statusPairing')}</span>
          )}
        </div>
      </header>

      <section className="content">
        {notice && <div className="notice" role="status">{notice}</div>}

        {view === 'loading' && <div className="empty-state">{t('loading')}</div>}

        {view === 'password' && (
          <form className="access-card" onSubmit={submitPassword}>
            <p className="eyebrow">{t('accessEyebrow')}</p>
            <h1>{t('accessTitle')}</h1>
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={t('accessPlaceholder')}
              aria-label={t('accessPlaceholder')}
            />
            <button className="primary-button" disabled={busy || !password}>{t('continue')}</button>
          </form>
        )}

        {view === 'lobby' && room && (
          <section className="pairing-layout">
            <article className="pairing-card">
              <p className="eyebrow">{t('roomEyebrow')}</p>
              <h1>{t('connectTitle')}</h1>
              <p className="confirmation-code">{t('verificationCode')} <strong>{roomConfirmationCode}</strong></p>
              <div className="qr-frame"><QRCodeSVG value={invitation} size={208} marginSize={0} /></div>
              <div className="link-row">
                <input value={invitation} readOnly aria-label={t('roomEyebrow')} />
                <button className="icon-button" type="button" onClick={copyInvite} aria-label={t('copy')}>{t('copy')}</button>
              </div>
              <p className="quiet">{t('automaticPairing', { time: expiryLabel(room.expiresAt, t) })}</p>
              <button className="danger-link" type="button" disabled={busy} onClick={destroyRoom}>{t('destroyRoom')}</button>
            </article>
          </section>
        )}

        {view === 'rejected' && (
          <section className="waiting-card">
            <p className="eyebrow">{t('unavailableEyebrow')}</p>
            <h1>{t('unavailableTitle')}</h1>
            <p className="quiet">{t('unavailableDescription')}</p>
          </section>
        )}

        {view === 'ended' && (
          <section className="waiting-card">
            <p className="eyebrow">{t('closedEyebrow')}</p>
            <h1>{t('closedTitle')}</h1>
            <button className="primary-button" type="button" onClick={() => window.location.assign('/')}>{t('createRoom')}</button>
          </section>
        )}

        {view === 'error' && (
          <section className="waiting-card">
            <p className="eyebrow">{t('connectionEyebrow')}</p>
            <h1>{t('connectionTitle')}</h1>
            <button className="primary-button" type="button" onClick={() => window.location.reload()}>{t('retry')}</button>
          </section>
        )}

        {view === 'active' && room && (
          <section className="clipboard-page">
            <div className="room-toolbar">
              <button className="danger-link" type="button" disabled={busy} onClick={destroyRoom}>{t('destroyRoom')}</button>
            </div>
            <div className="composer-card">
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={t('composerPlaceholder')}
                aria-label={t('composerPlaceholder')}
                rows="3"
              />
              <button className="primary-button" type="button" disabled={busy} onClick={sendClipboard}>
                {draft.length === 0 ? t('readClipboard') : t('send')}
              </button>
            </div>
            <div className="feed" aria-live="polite">
              {cards.length === 0 ? (
                <p className="empty-feed">{t('emptyFeed')}</p>
              ) : (
                cards.map((card) => (
                  <article className="clipboard-card" key={`${card.sender}-${card.id}-${card.createdAt}`}>
                    <div className="card-meta">
                      <span>{card.sender === room.role ? t('thisDevice') : t('pairedDevice')}</span>
                      <span>{formatTime(card.createdAt, locale)}</span>
                    </div>
                    <pre>{card.text}</pre>
                    <button className="copy-link" type="button" onClick={() => copyCard(card.text)}>{t('copy')}</button>
                  </article>
                ))
              )}
            </div>
          </section>
        )}
      </section>
    </main>
  );
}
