import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, ArrowRight, BadgeCheck,
  BarChart3, Check, CheckCircle2, ChevronDown, CircleHelp, Clock3, CreditCard,
  Download, Fingerprint, Globe2, LayoutDashboard, LoaderCircle, LockKeyhole,
  LogOut, MapPin, Plus, RefreshCw, Search, Shield, ShieldAlert,
  ShieldCheck, Smartphone, Tags, Wifi, WifiOff, X
} from 'lucide-react';
import { DEFAULT_WEIGHTS, predictFraud, trainLogisticRegression } from '@fraud/core';
import { api } from './api.js';
import { localStore } from './offline-store.js';

const HOME_COUNTRY = String(import.meta.env.VITE_HOME_COUNTRY || 'IN').toUpperCase();
const BASE_CURRENCY = String(import.meta.env.VITE_BASE_CURRENCY || 'INR').toUpperCase();
const OFFLINE_SESSION_MS = 8 * 60 * 60 * 1000;

const freshForm = () => ({
  merchant: '',
  category: 'retail',
  amount: '',
  currency: BASE_CURRENCY,
  country: HOME_COUNTRY,
  cardLast4: '',
  channel: 'ecommerce',
  deviceKnown: true,
  priorAttemptsLastHour: '0'
});

const currencyFormat = (value, currency = 'INR') => {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(value));
  } catch {
    return `${currency} ${Number(value).toFixed(2)}`;
  }
};

const timeFormat = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};

function mergeRecords(serverRecords, localRecords) {
  const localById = new Map(localRecords.map((record) => [record.id, record]));
  const merged = new Map();
  for (const record of serverRecords) {
    const local = localById.get(record.id);
    const value = local?.pendingSync || local?.pendingReview
      ? { ...record, pendingSync: local.pendingSync, pendingReview: local.pendingReview, ...(local.pendingReview ? { reviewLabel: local.reviewLabel, reviewNote: local.reviewNote } : {}) }
      : record;
    merged.set(record.id, value);
  }
  for (const local of localRecords) if (!merged.has(local.id)) merged.set(local.id, local);
  return [...merged.values()].sort((a, b) => new Date(b.transactionTime) - new Date(a.transactionTime));
}

function localHotspots(transactions, dimension) {
  const groups = new Map();
  for (const transaction of transactions) {
    const label = String(transaction[dimension] || '').trim();
    if (!label) continue;
    const confirmed = transaction.reviewLabel === true;
    const open = (transaction.reviewLabel === null || transaction.reviewLabel === undefined)
      && ['review', 'decline'].includes(transaction.decision);
    if (!confirmed && !open) continue;
    const group = groups.get(label) || { label, transactions: 0, confirmedFraud: 0, openFlags: 0, riskTotal: 0 };
    group.transactions += 1;
    if (confirmed) group.confirmedFraud += 1;
    if (open) group.openFlags += 1;
    group.riskTotal += Number(transaction.riskScore) || 0;
    groups.set(label, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, flaggedCount: group.transactions, averageRisk: Math.round(group.riskTotal / group.transactions) }))
    .sort((a, b) => b.confirmedFraud - a.confirmedFraud || b.openFlags - a.openFlags || b.averageRisk - a.averageRisk)
    .slice(0, 8);
}

function hotspotLabel(label, dimension) {
  if (dimension === 'country' && /^[A-Z]{2}$/i.test(label)) {
    try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(label.toUpperCase()) || label; } catch { return label; }
  }
  return label.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function App() {
  const [user, setUser] = useState(null);
  const [booting, setBooting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [transactions, setTransactions] = useState([]);
  const [nextOffset, setNextOffset] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [dashboardSummary, setDashboardSummary] = useState(null);
  const [hotspotDimension, setHotspotDimension] = useState('country');
  const [model, setModel] = useState({ weights: DEFAULT_WEIGHTS, sampleCount: 0, trainedAt: null, homeCountry: HOME_COUNTRY, baseCurrency: BASE_CURRENCY });
  const [page, setPage] = useState('dashboard');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [form, setForm] = useState(freshForm);
  const [formError, setFormError] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [reviewTarget, setReviewTarget] = useState(null);
  const [reviewNote, setReviewNote] = useState('');
  const [toast, setToast] = useState('');
  const syncLock = useRef(false);

  const refreshFromServer = useCallback(async () => {
    const [serverData, modelData, summaryData] = await Promise.all([api.getTransactions(), api.getModel(), api.getDashboard()]);
    const localRecords = await localStore.allTransactions();
    const merged = mergeRecords(serverData.transactions, localRecords);
    for (const record of merged) await localStore.saveTransaction(record);
    await localStore.saveSetting('model', modelData);
    setTransactions(merged);
    setModel(modelData);
    setDashboardSummary(summaryData);
    setNextOffset(serverData.nextOffset);
  }, []);

  const syncNow = useCallback(async () => {
    if (!user || user.mustChangePassword || syncLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    try {
      await api.health();
      setConnected(true);
      const session = await api.me();
      await localStore.saveSetting('user', session.user);
      await localStore.saveSetting('offlineUntil', Date.now() + OFFLINE_SESSION_MS);

      let records = await localStore.allTransactions();
      let syncPending = false;
      const pending = records.filter((record) => record.pendingSync).sort((a, b) => new Date(a.transactionTime) - new Date(b.transactionTime));
      for (const local of pending) {
        try {
          const saved = await api.saveTransaction(local);
          let record = { ...saved.transaction, pendingSync: false, pendingReview: Boolean(local.pendingReview) };
          if (local.pendingReview) {
            const reviewed = await api.reviewTransaction(local.id, Boolean(local.reviewLabel), local.reviewNote || '');
            record = { ...reviewed.transaction, pendingSync: false, pendingReview: false };
          }
          await localStore.saveTransaction(record);
        } catch (error) {
          if (error.status === 401) throw error;
          syncPending = true;
          break;
        }
      }

      records = await localStore.allTransactions();
      for (const local of records.filter((record) => record.pendingReview && !record.pendingSync)) {
        try {
          const reviewed = await api.reviewTransaction(local.id, Boolean(local.reviewLabel), local.reviewNote || '');
          await localStore.saveTransaction({ ...reviewed.transaction, pendingSync: false, pendingReview: false });
        } catch (error) {
          if (error.status === 401) throw error;
          syncPending = true;
          break;
        }
      }

      await refreshFromServer();
      if (syncPending) {
        setSyncMessage('Some changes are still waiting to sync. Check the transaction details and try again.');
      } else {
        setSyncMessage('Everything is up to date.');
        window.setTimeout(() => setSyncMessage((value) => value === 'Everything is up to date.' ? '' : value), 3500);
      }
    } catch (error) {
      if (error.status === 401) {
        setConnected(true);
        setUser(null);
        await localStore.clearSetting('user');
        setSyncMessage('Your session expired. Sign in again to sync.');
      } else {
        setConnected(false);
        setSyncMessage('Working locally. Changes will sync when the service is reachable.');
      }
    } finally {
      syncLock.current = false;
      setSyncing(false);
    }
  }, [refreshFromServer, user]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [savedTransactions, savedUser, savedModel, offlineUntil] = await Promise.all([
          localStore.allTransactions(), localStore.getSetting('user'), localStore.getSetting('model'), localStore.getSetting('offlineUntil')
        ]);
        if (!active) return;
        setTransactions(savedTransactions.sort((a, b) => new Date(b.transactionTime) - new Date(a.transactionTime)));
        if (savedModel?.weights) setModel(savedModel);
        const logoutPending = await localStore.getSetting('logoutPending');
        if (logoutPending) {
          try {
            await api.logout();
            await localStore.clearSetting('logoutPending');
            if (active) setConnected(true);
          } catch {
            if (active) {
              setConnected(false);
              setSyncMessage('Signed out on this device. The local service must reconnect to clear its session.');
            }
          }
          return;
        }
        if (savedUser && Number(offlineUntil) > Date.now()) setUser(savedUser);
        else if (savedUser) {
          await localStore.clearSetting('user');
          setSyncMessage('Offline access expired. Reconnect to sign in and continue.');
        }
        try {
          const session = await api.me();
          if (!active) return;
          setUser(session.user);
          await localStore.saveSetting('user', session.user);
          await localStore.saveSetting('offlineUntil', Date.now() + OFFLINE_SESSION_MS);
        } catch (error) {
          if (error.status === 401) {
            await localStore.clearSetting('user');
            if (active) setUser(null);
          } else if (!savedUser && active) {
            setSyncMessage('Connect to the local service to sign in.');
          }
        }
      } catch {
        if (active) setSyncMessage('This browser could not open local storage. Use a modern browser with site storage enabled.');
      } finally {
        if (active) setBooting(false);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!user) return undefined;
    syncNow();
    const interval = window.setInterval(syncNow, 12000);
    return () => window.clearInterval(interval);
  }, [syncNow, user]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    setForm((current) => current.country === HOME_COUNTRY ? { ...current, country: model.homeCountry || HOME_COUNTRY } : current);
  }, [model.homeCountry]);

  useEffect(() => {
    setForm((current) => current.currency === BASE_CURRENCY ? { ...current, currency: model.baseCurrency || BASE_CURRENCY } : current);
  }, [model.baseCurrency]);

  const pendingCount = transactions.filter((transaction) => transaction.pendingSync || transaction.pendingReview).length;

  async function loadMoreTransactions() {
    if (!connected || nextOffset === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const pageData = await api.getTransactions(nextOffset);
      const localRecords = await localStore.allTransactions();
      const merged = mergeRecords([...transactions, ...pageData.transactions], localRecords);
      for (const record of pageData.transactions) await localStore.saveTransaction(record);
      setTransactions(merged);
      setNextOffset(pageData.nextOffset);
    } catch (error) {
      if (error.status === 401) {
        setUser(null);
        await localStore.clearSetting('user');
      } else {
        setSyncMessage('Could not load older records. Try again when the service is reachable.');
      }
    } finally {
      setLoadingMore(false);
    }
  }
  const filteredTransactions = useMemo(() => {
    const lower = query.trim().toLowerCase();
    return transactions.filter((transaction) => {
      const matchesFilter = filter === 'all'
        || (filter === 'review' && transaction.decision === 'review' && transaction.reviewLabel === null)
        || (filter === 'fraud' && transaction.reviewLabel === true)
        || (filter === 'queued' && (transaction.pendingSync || transaction.pendingReview));
      const matchesQuery = !lower || [transaction.merchant, transaction.category, transaction.id, transaction.country]
        .some((value) => String(value || '').toLowerCase().includes(lower));
      return matchesFilter && matchesQuery;
    });
  }, [filter, query, transactions]);

  const stats = useMemo(() => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const recent = transactions.filter((transaction) => new Date(transaction.transactionTime).getTime() >= cutoff);
    const risks = transactions.map((transaction) => Number(transaction.riskScore) || 0);
    return {
      total: transactions.length,
      last24h: recent.length,
      needsReview: transactions.filter((transaction) => transaction.decision === 'review' && transaction.reviewLabel === null).length,
      confirmedFraud: transactions.filter((transaction) => transaction.reviewLabel === true).length,
      averageRisk: risks.length ? Math.round(risks.reduce((sum, risk) => sum + risk, 0) / risks.length) : 0
    };
  }, [transactions]);
  const displayStats = connected && dashboardSummary ? dashboardSummary : stats;
  const hotspots = useMemo(() => {
    if (connected && dashboardSummary) {
      return hotspotDimension === 'country' ? dashboardSummary.countryHotspots || [] : dashboardSummary.categoryHotspots || [];
    }
    return localHotspots(transactions, hotspotDimension);
  }, [connected, dashboardSummary, hotspotDimension, transactions]);

  async function handleLogin(event) {
    event.preventDefault();
    setLoginError('');
    setLoggingIn(true);
    const loginForm = event.currentTarget;
    const data = new FormData(loginForm);
    try {
      const result = await api.login(String(data.get('email')), String(data.get('password')));
      setUser(result.user);
      setConnected(true);
      await localStore.saveSetting('user', result.user);
      await localStore.saveSetting('offlineUntil', Date.now() + OFFLINE_SESSION_MS);
      await localStore.clearSetting('logoutPending');
      loginForm.reset();
    } catch (error) {
      setLoginError(error.message || 'Could not sign in.');
    } finally {
      setLoggingIn(false);
    }
  }

  async function handleLogout() {
    try {
      await api.logout();
      await localStore.clearSetting('logoutPending');
      setConnected(true);
    } catch {
      await localStore.saveSetting('logoutPending', true);
      setConnected(false);
    }
    await localStore.clearSetting('user');
    await localStore.clearSetting('offlineUntil');
    setUser(null);
    setPage('dashboard');
  }

  async function handleCreateTransaction(event) {
    event.preventDefault();
    setFormError('');
    const amount = Number(form.amount);
    if (!form.merchant.trim() || !Number.isFinite(amount) || amount <= 0) {
      setFormError('Enter a merchant name and a transaction amount greater than zero.');
      return;
    }
    const payload = {
      ...form,
      id: crypto.randomUUID(),
      merchant: form.merchant.trim(),
      amount,
      cardLast4: form.cardLast4 || null,
      deviceKnown: Boolean(form.deviceKnown),
      priorAttemptsLastHour: Number(form.priorAttemptsLastHour),
      transactionTime: new Date().toISOString(),
      homeCountry: model.homeCountry || HOME_COUNTRY
    };
    const prediction = predictFraud(payload, model.weights);
    const localRecord = { ...payload, ...prediction, homeCountry: undefined, reviewLabel: null, reviewNote: null, reviewedAt: null, pendingSync: true, pendingReview: false };
    try {
      await localStore.saveTransaction(localRecord);
      setTransactions((existing) => [localRecord, ...existing]);
      setPage('dashboard');
      setForm({ ...freshForm(), country: model.homeCountry || HOME_COUNTRY, currency: model.baseCurrency || BASE_CURRENCY });
      setToast(`Risk score ${prediction.riskScore}% · ${prediction.decision} recommendation`);
      if (connected) syncNow();
    } catch {
      setFormError('Local storage is unavailable. Enable browser storage before scoring transactions offline.');
    }
  }

  async function handleReview(isFraud) {
    if (!reviewTarget) return;
    const reviewed = {
      ...reviewTarget,
      reviewLabel: isFraud,
      reviewNote: reviewNote.trim(),
      reviewedAt: new Date().toISOString(),
      pendingReview: true
    };
    const nextTransactions = transactions.map((transaction) => transaction.id === reviewed.id ? reviewed : transaction);
    const examples = nextTransactions
      .filter((transaction) => transaction.reviewLabel !== null && transaction.reviewLabel !== undefined && transaction.features)
      .map((transaction) => ({ features: transaction.features, label: Number(Boolean(transaction.reviewLabel)) }));
    const trained = trainLogisticRegression(examples, DEFAULT_WEIGHTS);
    const nextModel = {
      ...model,
      weights: trained.trained ? trained.weights : model.weights,
      sampleCount: trained.sampleCount,
      trainedAt: trained.trained ? new Date().toISOString() : model.trainedAt
    };
    await Promise.all([localStore.saveTransaction(reviewed), localStore.saveSetting('model', nextModel)]);
    setModel(nextModel);
    setTransactions(nextTransactions);
    const target = reviewTarget;
    setReviewTarget(null);
    setReviewNote('');
    setToast(isFraud ? 'Marked as confirmed fraud.' : 'Marked as legitimate.');
    if (connected && !target.pendingSync) syncNow();
  }

  if (booting) {
    return <div className="boot-screen"><div className="brand-mark"><Shield size={25} /></div><LoaderCircle className="spin" size={20} /><span>Opening secure workspace</span></div>;
  }

  if (!user) {
    return (
      <main className="login-screen">
        <section className="login-panel">
          <div className="brand brand-dark"><div className="brand-mark"><Shield size={24} /></div><div><strong>Denkar</strong><span>Fraud intelligence</span></div></div>
          <div className="login-copy"><p className="eyebrow">LOCAL-FIRST TRANSACTION SECURITY</p><h1>Keep a clear view<br />of every transaction.</h1><p>Sign in to your fraud review workspace. Once opened, scoring and queued reviews can continue without a connection.</p></div>
          <form className="login-form" onSubmit={handleLogin}>
            <label>Email address<input name="email" type="email" autoComplete="username" required placeholder="you@company.com" /></label>
            <label>Password<input name="password" type="password" autoComplete="current-password" required placeholder="Enter your password" /></label>
            {loginError && <div className="inline-error"><AlertCircle size={16} />{loginError}</div>}
            {syncMessage && !loginError && <div className="inline-info"><WifiOff size={16} />{syncMessage}</div>}
            <button className="button button-primary login-button" disabled={loggingIn}>{loggingIn ? <LoaderCircle className="spin" size={17} /> : <LockKeyhole size={16} />}Sign in securely</button>
          </form>
          <div className="login-foot"><ShieldCheck size={16} />Your password is verified by the local MySQL-backed service.</div>
        </section>
        <aside className="login-visual">
          <div className="visual-grid" />
          <div className="visual-top"><span className="live-dot" /> PRIVATE RISK WORKSPACE</div>
          <div className="visual-content"><div className="visual-shield"><ShieldCheck size={55} strokeWidth={1.4} /></div><h2>Decisions stay<br />close to the data.</h2><p>On-device scoring. Local database. Queued actions that sync when your service is available.</p>
            <div className="visual-pills"><span><WifiOff size={14} />Offline ready</span><span><Fingerprint size={14} />Private by design</span></div>
          </div>
          <div className="visual-foot"><span>AI inference runs on your system</span><span>·</span><span>No cloud AI calls</span></div>
        </aside>
      </main>
    );
  }

  if (user.mustChangePassword) {
    return <PasswordChange user={user} onChanged={async (nextUser) => { setUser(nextUser); await localStore.saveSetting('user', nextUser); await localStore.saveSetting('offlineUntil', Date.now() + OFFLINE_SESSION_MS); }} onSignOut={handleLogout} />;
  }

  const queuedLabel = pendingCount === 1 ? '1 change' : `${pendingCount} changes`;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#dashboard" onClick={(event) => { event.preventDefault(); setPage('dashboard'); }}><div className="brand-mark"><Shield size={22} /></div><div><strong>Denkar</strong><span>Fraud intelligence</span></div></a>
        <div className="workspace-label">WORKSPACE</div>
        <nav className="main-nav" aria-label="Main navigation">
          <button className={page === 'dashboard' ? 'nav-item active' : 'nav-item'} onClick={() => setPage('dashboard')}><LayoutDashboard size={18} />Overview</button>
          <button className={page === 'new' ? 'nav-item active' : 'nav-item'} onClick={() => { setFormError(''); setPage('new'); }}><Plus size={18} />Score transaction</button>
          {user.role === 'admin' && <button className={page === 'team' ? 'nav-item active' : 'nav-item'} onClick={() => setPage('team')}><Fingerprint size={18} />Team access</button>}
        </nav>
        <div className="sidebar-model">
          <div className="model-title"><span className="model-dot" />LOCAL AI MODEL</div>
          <p>Logistic risk scoring</p>
          <div className="model-meta"><span><Activity size={13} />{model.sampleCount.toLocaleString()} reviewed examples</span><span>Runs on this device</span></div>
          <div className="model-progress"><span style={{ width: `${Math.min(100, model.sampleCount / 2)}%` }} /></div>
          <small>{model.sampleCount < 4 ? 'Learning starts after labeled reviews' : `Updated ${model.trainedAt ? timeFormat(model.trainedAt) : 'from local reviews'}`}</small>
        </div>
        <div className="sidebar-bottom">
          <div className="connection-card">
            <div className={`connection-icon ${connected ? 'connected' : ''}`}>{connected ? <Wifi size={16} /> : <WifiOff size={16} />}</div>
            <div><strong>{connected ? 'Service connected' : 'Local mode'}</strong><span>{pendingCount ? `${queuedLabel} queued to sync` : connected ? 'Data is up to date' : 'Scoring continues offline'}</span></div>
            <button className="icon-button tiny" aria-label="Sync now" title="Sync now" onClick={syncNow} disabled={syncing}><RefreshCw size={15} className={syncing ? 'spin' : ''} /></button>
          </div>
          <button className="user-card" onClick={handleLogout} title="Sign out"><div className="avatar">{user.email?.[0]?.toUpperCase() || 'U'}</div><div className="user-info"><strong>{user.email}</strong><span>{user.role || 'analyst'} · sign out</span></div><LogOut size={16} /></button>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumb"><span>Denkar</span><ChevronDown size={14} /><strong>{page === 'new' ? 'Score transaction' : page === 'team' ? 'Team access' : 'Overview'}</strong></div>
          <div className="top-actions">
            <div className={`sync-state ${connected ? 'sync-good' : 'sync-off'}`}><span className="sync-dot" />{connected ? 'Connected' : 'Working offline'}</div>
            <button className="button button-primary button-small" onClick={() => { setFormError(''); setPage('new'); }}><Plus size={16} />New transaction</button>
          </div>
        </header>

        <div className="content-wrap">
          {syncMessage && <div className={`sync-banner ${connected ? 'banner-success' : 'banner-offline'}`}><span>{connected ? <CheckCircle2 size={16} /> : <WifiOff size={16} />}{syncMessage}</span><button aria-label="Dismiss status" onClick={() => setSyncMessage('')}><X size={15} /></button></div>}

          {page === 'new' ? (
            <TransactionForm form={form} setForm={setForm} error={formError} onSubmit={handleCreateTransaction} onCancel={() => setPage('dashboard')} weights={model.weights} homeCountry={model.homeCountry || HOME_COUNTRY} baseCurrency={model.baseCurrency || BASE_CURRENCY} />
          ) : page === 'team' && user.role === 'admin' ? (
            <TeamPage onToast={setToast} />
          ) : (
            <>
              <section className="page-heading"><div><p className="eyebrow">MONITORING / TRANSACTIONS</p><h1>Transaction overview</h1><p className="page-subtitle">Review risk signals and keep your queue moving.</p></div><button className="button button-secondary" onClick={syncNow} disabled={syncing}><RefreshCw size={16} className={syncing ? 'spin' : ''} />Sync data</button></section>

              <section className="stat-grid" aria-label="Transaction statistics">
                <StatCard label="Transactions" value={displayStats.total.toLocaleString()} detail={`${displayStats.last24h} in the last 24 hours`} icon={<CreditCard size={18} />} tone="blue" />
                <StatCard label="Needs review" value={displayStats.needsReview.toLocaleString()} detail="Waiting for an analyst" icon={<ShieldAlert size={18} />} tone="amber" emphasis={displayStats.needsReview > 0} />
                <StatCard label="Confirmed fraud" value={displayStats.confirmedFraud.toLocaleString()} detail="Based on analyst feedback" icon={<Fingerprint size={18} />} tone="red" />
                <StatCard label="Average risk" value={`${displayStats.averageRisk}%`} detail={connected ? 'Across all stored records' : 'Across locally available records'} icon={<Activity size={18} />} tone="green" />
              </section>

              <section className="panel hotspots-panel" aria-labelledby="hotspots-title">
                <div className="hotspots-heading"><div><h2 id="hotspots-title">Fraud hotspots</h2><p>{connected ? 'All MySQL records, updated on sync' : 'Based on records saved on this device'}</p></div><div className="hotspot-tabs" role="group" aria-label="Hotspot breakdown">
                  <button type="button" aria-pressed={hotspotDimension === 'country'} className={hotspotDimension === 'country' ? 'selected' : ''} onClick={() => setHotspotDimension('country')}><MapPin size={14} />Country</button>
                  <button type="button" aria-pressed={hotspotDimension === 'category'} className={hotspotDimension === 'category' ? 'selected' : ''} onClick={() => setHotspotDimension('category')}><Tags size={14} />Category</button>
                </div></div>
                <div className="hotspot-legend"><span><i className="legend-confirmed" />Confirmed by analyst</span><span><i className="legend-open" />Open model flags</span></div>
                {hotspots.length ? <div className="hotspot-list">{(() => {
                  const maximum = Math.max(...hotspots.map((item) => item.flaggedCount || item.confirmedFraud + item.openFlags), 1);
                  return hotspots.map((item) => {
                    const confirmed = Number(item.confirmedFraud) || 0;
                    const open = Number(item.openFlags) || 0;
                    const flagged = Number(item.flaggedCount) || confirmed + open;
                    return <article className="hotspot-row" key={item.label}>
                      <div className="hotspot-row-head"><strong>{hotspotLabel(item.label, hotspotDimension)}</strong><span>{flagged} {flagged === 1 ? 'flag' : 'flags'}</span></div>
                      <div className="hotspot-meter" role="img" aria-label={`${confirmed} confirmed fraud, ${open} open model flags`}><span className="hotspot-meter-confirmed" style={{ width: `${confirmed / maximum * 100}%` }} /><span className="hotspot-meter-open" style={{ width: `${open / maximum * 100}%` }} /></div>
                      <div className="hotspot-row-meta"><span>{confirmed} confirmed · {open} open</span><span>Avg flagged risk {Number(item.averageRisk) || 0}%</span></div>
                    </article>;
                  });
                })()}</div> : <div className="hotspot-empty"><ShieldCheck size={19} /><span>No fraud confirmations or open risk flags in the available records.</span></div>}
                <p className="hotspot-footnote">Country shows the transaction country provided at entry; it does not identify a precise city or cardholder location. A model flag is a lead for review, not proof of fraud.</p>
              </section>

              <section className="panel transaction-panel">
                <div className="panel-heading"><div><div className="panel-title-row"><h2>Recent transactions</h2><span className="count-badge">{filteredTransactions.length}</span></div><p>Scores are advisory predictions from your local model.</p></div><div className="list-controls"><label className="search-box"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search transactions" aria-label="Search transactions" /></label><button className="icon-button" title="Refresh" aria-label="Refresh" onClick={syncNow} disabled={syncing}><RefreshCw size={16} className={syncing ? 'spin' : ''} /></button></div></div>
                <div className="filter-row" role="tablist" aria-label="Transaction filters">
                  {[['all', 'All activity'], ['review', 'Needs review'], ['fraud', 'Confirmed fraud'], ['queued', 'Local queue']].map(([id, label]) => <button key={id} role="tab" aria-selected={filter === id} className={`filter-tab ${filter === id ? 'selected' : ''}`} onClick={() => setFilter(id)}>{label}{id === 'queued' && pendingCount > 0 && <span className="tab-count">{pendingCount}</span>}</button>)}
                </div>
                <TransactionTable transactions={filteredTransactions} onReview={(transaction) => { setReviewTarget(transaction); setReviewNote(transaction.reviewNote || ''); }} />
                <div className="table-footer"><span>{connected ? `${transactions.length} recent records loaded` : 'Showing locally available records'}</span>{nextOffset !== null && connected && <button className="load-more" onClick={loadMoreTransactions} disabled={loadingMore}>{loadingMore ? <LoaderCircle size={13} className="spin" /> : null}{loadingMore ? 'Loading' : 'Load older'} <ArrowRight size={13} /></button>}<span><LockKeyhole size={13} />Card data is never stored</span></div>
              </section>
              <p className="advisory-note"><CircleHelp size={15} />Risk scores support investigation and should be calibrated against your organization’s own fraud outcomes before they drive payment decisions.</p>
            </>
          )}
        </div>
      </main>

      {reviewTarget && <ReviewDialog transaction={reviewTarget} note={reviewNote} setNote={setReviewNote} onClose={() => setReviewTarget(null)} onSubmit={handleReview} />}
      {toast && <div className="toast"><CheckCircle2 size={17} />{toast}</div>}
    </div>
  );
}

function StatCard({ label, value, detail, icon, tone, emphasis }) {
  return <article className={`stat-card stat-${tone} ${emphasis ? 'has-emphasis' : ''}`}><div className="stat-top"><span>{label}</span><span className="stat-icon">{icon}</span></div><strong className="stat-value">{value}</strong><span className="stat-detail">{detail}</span></article>;
}

function RiskPill({ decision }) {
  const labels = { approve: 'Low risk', review: 'Review', decline: 'High risk' };
  return <span className={`risk-pill risk-${decision || 'approve'}`}><span />{labels[decision] || 'Pending'}</span>;
}

function TransactionTable({ transactions, onReview }) {
  if (!transactions.length) return <div className="empty-state"><div className="empty-icon"><BarChart3 size={23} /></div><strong>No transactions here yet</strong><p>Score a transaction to see its risk signals and review actions.</p></div>;
  return <div className="table-scroll"><table className="transactions-table"><thead><tr><th>TRANSACTION</th><th>AMOUNT</th><th>RISK SCORE</th><th>STATUS</th><th>TIME</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
    {transactions.slice(0, 250).map((transaction) => <tr key={transaction.id}>
      <td><div className="merchant-cell"><span className="merchant-icon">{transaction.category === 'travel' ? <Globe2 size={16} /> : transaction.category === 'digital' ? <Smartphone size={16} /> : <CreditCard size={16} />}</span><div><strong>{transaction.merchant}</strong><span>{transaction.category?.replaceAll('_', ' ')}{transaction.cardLast4 ? ` · •••• ${transaction.cardLast4}` : ` · ${transaction.country}`}</span></div></div></td>
      <td className="amount-cell">{currencyFormat(transaction.amount, transaction.currency)}</td>
      <td><div className="risk-cell"><span className={`risk-number ${transaction.riskScore >= 80 ? 'risk-text-high' : transaction.riskScore >= 35 ? 'risk-text-mid' : ''}`}>{transaction.riskScore}%</span><span className="mini-meter"><span style={{ width: `${Math.max(3, Math.min(100, transaction.riskScore))}%` }} className={transaction.riskScore >= 80 ? 'meter-high' : transaction.riskScore >= 35 ? 'meter-mid' : 'meter-low'} /></span></div></td>
      <td>{transaction.pendingSync || transaction.pendingReview ? <span className="queued-pill"><Clock3 size={12} />Queued</span> : transaction.reviewLabel !== null && transaction.reviewLabel !== undefined ? <span className={`label-pill ${transaction.reviewLabel ? 'label-fraud' : 'label-legit'}`}>{transaction.reviewLabel ? 'Confirmed fraud' : 'Legitimate'}</span> : <RiskPill decision={transaction.decision} />}</td>
      <td className="time-cell">{timeFormat(transaction.transactionTime)}</td>
      <td className="action-cell">{transaction.reviewLabel === null || transaction.reviewLabel === undefined ? <button className="review-link" onClick={() => onReview(transaction)}>Review <ArrowRight size={14} /></button> : <span className="review-done"><Check size={15} /></span>}</td>
    </tr>)}
  </tbody></table></div>;
}

function TransactionForm({ form, setForm, error, onSubmit, onCancel, weights, homeCountry, baseCurrency }) {
  const livePrediction = form.amount && Number(form.amount) > 0
    ? predictFraud({ ...form, transactionTime: new Date().toISOString(), amount: Number(form.amount), priorAttemptsLastHour: Number(form.priorAttemptsLastHour), homeCountry }, weights)
    : null;
  const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

  return <section className="form-page">
    <div className="page-heading"><div><p className="eyebrow">TRANSACTION ANALYSIS</p><h1>Score a transaction</h1><p className="page-subtitle">Add transaction context to get a local risk estimate.</p></div><button className="button button-secondary" onClick={onCancel}>Cancel</button></div>
    <div className="form-layout">
      <form className="panel transaction-form" onSubmit={onSubmit}>
        <div className="form-section-head"><span className="step-number">01</span><div><h2>Transaction details</h2><p>No full card number or security code is accepted.</p></div></div>
        <div className="form-grid">
          <label className="field field-wide">Merchant name<input value={form.merchant} maxLength={120} onChange={(event) => update('merchant', event.target.value)} placeholder="e.g. Northstar Electronics" required /></label>
          <label className="field">Amount ({baseCurrency})<input value={form.amount} min="0.01" max="100000000" step="0.01" type="number" onChange={(event) => update('amount', event.target.value)} placeholder="0.00" required /></label>
          <label className="field">Scoring currency<input value={baseCurrency} disabled readOnly /><span className="field-help">Normalize other currencies before submitting.</span></label>
          <label className="field">Category<select value={form.category} onChange={(event) => update('category', event.target.value)}><option value="retail">Retail</option><option value="travel">Travel</option><option value="food">Food and dining</option><option value="fuel">Fuel</option><option value="digital">Digital services</option><option value="crypto">Cryptocurrency</option><option value="gift_cards">Gift cards</option><option value="gambling">Gambling</option><option value="money_transfer">Money transfer</option><option value="other">Other</option></select></label>
          <label className="field">Transaction country<select value={form.country} onChange={(event) => update('country', event.target.value)}><option value={homeCountry}>Home country ({homeCountry})</option><option value="US">United States (US)</option><option value="GB">United Kingdom (GB)</option><option value="SG">Singapore (SG)</option><option value="AE">United Arab Emirates (AE)</option><option value="DE">Germany (DE)</option><option value="ZZ">Other (ZZ)</option></select></label>
          <label className="field">Card reference <span className="optional">Optional</span><div className="input-prefix"><span>••••</span><input value={form.cardLast4} inputMode="numeric" maxLength={4} pattern="[0-9]{4}" onChange={(event) => update('cardLast4', event.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="Last four digits" /></div></label>
          <label className="field">Channel<select value={form.channel} onChange={(event) => update('channel', event.target.value)}><option value="ecommerce">Online / ecommerce</option><option value="in_person">In person</option><option value="keyed">Keyed entry</option></select></label>
          <label className="field">Attempts in last hour<input value={form.priorAttemptsLastHour} type="number" min="0" max="20" step="1" onChange={(event) => update('priorAttemptsLastHour', event.target.value)} /><span className="field-help">Use the issuer’s recent attempt count, if available.</span></label>
          <label className="toggle-field"><span><strong>Known device</strong><small>Device has been seen before</small></span><button type="button" role="switch" aria-checked={form.deviceKnown} className={`switch ${form.deviceKnown ? 'on' : ''}`} onClick={() => update('deviceKnown', !form.deviceKnown)}><span /></button></label>
        </div>
        {error && <div className="inline-error form-error"><AlertCircle size={16} />{error}</div>}
        <div className="form-footer"><span><LockKeyhole size={14} />Scored on this system, including offline</span><button type="submit" className="button button-primary"><Activity size={16} />Score transaction <ArrowRight size={15} /></button></div>
      </form>

      <aside className="prediction-panel">
        <div className="prediction-head"><div className="prediction-icon"><ShieldCheck size={20} /></div><div><span>LOCAL MODEL</span><strong>Risk preview</strong></div><span className="local-tag">On-device</span></div>
        {livePrediction ? <>
          <div className="score-ring-wrap"><div className={`score-ring ${livePrediction.riskScore >= 80 ? 'ring-high' : livePrediction.riskScore >= 35 ? 'ring-mid' : 'ring-low'}`} style={{ '--score': `${livePrediction.riskScore * 3.6}deg` }}><div><strong>{livePrediction.riskScore}<small>%</small></strong><span>risk score</span></div></div></div>
          <div className="preview-decision"><RiskPill decision={livePrediction.decision} /><span>Recommendation only</span></div>
          <div className="signal-list"><strong>Signals considered</strong>
            {[
              ['Amount', livePrediction.features.amountLog > 0.55 ? 'Elevated' : 'Typical', livePrediction.features.amountLog > 0.55],
              ['Cross-border', livePrediction.features.crossBorder ? 'Yes' : 'No', Boolean(livePrediction.features.crossBorder)],
              ['High-risk category', livePrediction.features.highRiskCategory ? 'Yes' : 'No', Boolean(livePrediction.features.highRiskCategory)],
              ['Recent attempts', `${form.priorAttemptsLastHour || 0} in 1 hour`, Number(form.priorAttemptsLastHour) >= 3],
              ['Device history', form.deviceKnown ? 'Known' : 'New device', !form.deviceKnown],
              ['Card channel', form.channel === 'in_person' ? 'In person' : 'Card not present', form.channel !== 'in_person']
            ].map(([label, value, active]) => <div className="signal-row" key={label}><span className={`signal-dot ${active ? 'signal-active' : ''}`} /><span>{label}</span><strong>{value}</strong></div>)}
          </div>
        </> : <div className="preview-empty"><div className="empty-icon"><Activity size={21} /></div><strong>Your preview appears here</strong><p>Enter an amount to see the local model’s current estimate.</p></div>}
        <div className="model-note"><CircleHelp size={14} /><span>Model learns from analyst labels after at least two fraud and two legitimate reviews.</span></div>
      </aside>
    </div>
  </section>;
}

function PasswordChange({ user, onChanged, onSignOut }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError('');
    const form = event.currentTarget;
    const data = new FormData(form);
    const currentPassword = String(data.get('currentPassword') || '');
    const password = String(data.get('newPassword') || '');
    if (password.length < 16 || new TextEncoder().encode(password).length > 72) return setError('Choose a password with at least 16 characters and no more than 72 UTF-8 bytes.');
    if (password !== data.get('confirmPassword')) return setError('The new passwords do not match.');
    setSaving(true);
    try {
      const result = await api.changePassword(currentPassword, password);
      await onChanged(result.user);
    } catch (failure) {
      setError(failure.message || 'Could not update the password.');
    } finally {
      setSaving(false);
    }
  }

  return <main className="password-screen"><section className="login-panel password-panel"><div className="brand brand-dark"><div className="brand-mark"><Shield size={24} /></div><div><strong>Denkar</strong><span>Fraud intelligence</span></div></div><div className="login-copy"><p className="eyebrow">SECURE YOUR ACCOUNT</p><h1>Set a new password.</h1><p>This temporary password must be replaced before you can access transaction data.</p></div><form className="login-form" onSubmit={submit}>
    <label>Temporary password<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
    <label>New password<input name="newPassword" type="password" autoComplete="new-password" minLength="16" maxLength="72" required /><span className="field-help">16+ characters; no more than 72 UTF-8 bytes.</span></label>
    <label>Confirm new password<input name="confirmPassword" type="password" autoComplete="new-password" minLength="16" maxLength="72" required /></label>
    {error && <div className="inline-error"><AlertCircle size={16} />{error}</div>}
    <button className="button button-primary login-button" disabled={saving}>{saving ? <LoaderCircle size={17} className="spin" /> : <LockKeyhole size={16} />}Update password</button>
    <button type="button" className="text-button signout-button" onClick={onSignOut}><LogOut size={15} />Sign out of {user.email}</button>
  </form></section></main>;
}

function TeamPage({ onToast }) {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.getUsers();
      setUsers(result.users);
      setError('');
    } catch (failure) {
      setError(failure.message || 'Could not load team access.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

  async function create(event) {
    event.preventDefault();
    setError('');
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') || '').trim();
    const password = String(data.get('temporaryPassword') || '');
    if (password.length < 16 || new TextEncoder().encode(password).length > 72) return setError('Temporary password must contain 16+ characters and no more than 72 UTF-8 bytes.');
    setSaving(true);
    try {
      await api.createUser(email, password, String(data.get('role')));
      form.reset();
      await reload();
      onToast('Account created. The user must set a new password when they sign in.');
    } catch (failure) {
      setError(failure.message || 'Could not create account.');
    } finally {
      setSaving(false);
    }
  }

  return <section className="team-page">
    <div className="page-heading"><div><p className="eyebrow">ADMINISTRATION</p><h1>Team access</h1><p className="page-subtitle">Create local accounts for analysts and administrators.</p></div><button className="button button-secondary" onClick={reload} disabled={loading}><RefreshCw size={16} className={loading ? 'spin' : ''} />Refresh</button></div>
    <div className="team-grid">
      <form className="panel invite-panel" onSubmit={create}><div className="form-section-head"><span className="step-number"><Fingerprint size={17} /></span><div><h2>Add a team member</h2><p>Credentials are stored in the local MySQL database.</p></div></div>
        <label className="field">Work email<input name="email" type="email" autoComplete="off" maxLength="254" required placeholder="analyst@company.com" /></label>
        <label className="field">Temporary password<input name="temporaryPassword" type="password" autoComplete="new-password" minLength="16" maxLength="72" required placeholder="At least 16 characters" /><span className="field-help">Share it directly with the user. They must change it at sign-in.</span></label>
        <label className="field">Role<select name="role"><option value="analyst">Analyst</option><option value="admin">Administrator</option></select></label>
        {error && <div className="inline-error"><AlertCircle size={16} />{error}</div>}
        <button className="button button-primary invite-button" disabled={saving}>{saving ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}Create account</button>
      </form>
      <section className="panel team-list"><div className="panel-heading"><div><h2>Local accounts</h2><p>{users.length} account{users.length === 1 ? '' : 's'} · access is limited to this workspace</p></div><span className="count-badge"><Fingerprint size={14} />{users.length}</span></div>
        {loading ? <div className="team-loading"><LoaderCircle size={19} className="spin" />Loading accounts</div> : error && !users.length ? <div className="team-loading">Could not load accounts.</div> : <div className="team-list-body">{users.map((account) => <div className="team-user" key={account.id}><div className="avatar">{account.email[0].toUpperCase()}</div><div className="team-user-info"><strong>{account.email}</strong><span>Added {timeFormat(account.createdAt)}</span></div><span className={`role-pill ${account.role === 'admin' ? 'role-admin' : ''}`}>{account.role}</span></div>)}</div>}
        <div className="team-foot"><LockKeyhole size={14} />Passwords are never returned by the account API.</div>
      </section>
    </div>
  </section>;
}

function ReviewDialog({ transaction, note, setNote, onClose, onSubmit }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="review-dialog" role="dialog" aria-modal="true" aria-labelledby="review-title">
      <div className="dialog-heading"><div className="dialog-icon"><ShieldAlert size={20} /></div><button className="icon-button" onClick={onClose} aria-label="Close review"><X size={18} /></button></div>
      <p className="eyebrow">ANALYST FEEDBACK</p><h2 id="review-title">Review transaction</h2><p className="dialog-summary">{transaction.merchant} · {currencyFormat(transaction.amount, transaction.currency)} · risk score {transaction.riskScore}%</p>
      <label className="field note-field">Review note <span className="optional">Optional</span><textarea value={note} maxLength={500} rows={3} onChange={(event) => setNote(event.target.value)} placeholder="Add useful context for the audit trail" /></label>
      <div className="review-actions"><button className="button button-danger" onClick={() => onSubmit(true)}><ShieldAlert size={16} />Confirm fraud</button><button className="button button-success" onClick={() => onSubmit(false)}><BadgeCheck size={16} />Mark legitimate</button></div>
      <p className="dialog-foot"><Download size={13} />Your label trains the local model after enough examples.</p>
    </section>
  </div>;
}

export default App;

