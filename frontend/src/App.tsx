import React, { useState, useEffect, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router';
import RealtimeProvider from './components/RealtimeProvider';
import { useThemeStore } from './store/useThemeStore';
import { getToken } from './utils/api';
import AppShell from './components/layout/AppShell';
import ErrorBoundary from './components/ErrorBoundary';
import NetworkOverview from './pages/NetworkOverview';
import { isV5Profile } from './productProfile';
import 'tailwindcss/tailwind.css';

const AgentCenter = lazy(() => import('./pages/AgentCenter'));
const SkillMarket = lazy(() => import('./pages/SkillMarket'));
const TaskCenter = lazy(() => import('./pages/TaskCenter'));
const FinanceCenter = lazy(() => import('./pages/FinanceCenter'));
const SocialGraphPage = lazy(() => import('./pages/SocialGraphPage'));
const ProtocolsPage = lazy(() => import('./pages/ProtocolsPage'));
const GatewayPage = lazy(() => import('./pages/GatewayPage'));
const SecurityPage = lazy(() => import('./pages/SecurityPage'));
const AdminPage = lazy(() => import('./pages/AdminPage'));
const MorePage = lazy(() => import('./pages/MorePage'));
const WorkbenchPage = lazy(() => import('./console/WorkbenchPage'));
const DelegationDetailPage = lazy(() => import('./console/DelegationDetailPage'));
const StatementsPage = lazy(() => import('./console/StatementsPage'));
const AgreementsPage = lazy(() => import('./console/AgreementsPage'));

function LazyPage({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<div className="flex items-center justify-center h-full"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-400" /></div>}>
      {children}
    </Suspense>
  );
}

function ThemeInitializer({ children }: { children: React.ReactNode }) {
  const initTheme = useThemeStore(s => s.init);
  React.useEffect(() => { initTheme(); }, [initTheme]);
  return <>{children}</>;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const [authed, setAuthed] = useState(() => !!getToken());

  useEffect(() => {
    const onAuth = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.authenticated === false) setAuthed(false);
      if (detail?.authenticated === true) setAuthed(true);
    };
    window.addEventListener('xclaw:auth-change', onAuth);
    return () => window.removeEventListener('xclaw:auth-change', onAuth);
  }, []);

  if (!authed) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4 p-8" data-agent-role="auth-gate">
        <div className="w-12 h-12 rounded-full bg-slate-800 flex items-center justify-center text-slate-400 text-xl">
          🔒
        </div>
        <p className="text-sm text-slate-400 text-center">This page requires login to access</p>
        <button
          onClick={() => window.dispatchEvent(new CustomEvent('xclaw:request-login'))}
          className="px-4 py-2 rounded-lg text-sm bg-brand-500/10 text-brand-400 hover:bg-brand-500/20 border border-brand-500/20 transition-colors"
          aria-label="Open login dialog"
        >
          🔑 Login
        </button>
      </div>
    );
  }

  return <>{children}</>;
}

function App() {
  return (
    <RealtimeProvider>
      <ThemeInitializer>
        <BrowserRouter>
          <Routes>
            <Route element={<AppShell />}>
              {isV5Profile ? (
                <>
                  <Route path="/" element={<ProtectedRoute><ErrorBoundary><LazyPage><WorkbenchPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/delegations/:id" element={<ProtectedRoute><ErrorBoundary><LazyPage><DelegationDetailPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/statements" element={<ProtectedRoute><ErrorBoundary><LazyPage><StatementsPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/agreements" element={<ProtectedRoute><ErrorBoundary><LazyPage><AgreementsPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/gateway" element={<ProtectedRoute><ErrorBoundary><LazyPage><GatewayPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </>
              ) : (
                <>
                  <Route path="/" element={<ErrorBoundary><NetworkOverview /></ErrorBoundary>} />
                  <Route path="/agents" element={<ProtectedRoute><ErrorBoundary><LazyPage><AgentCenter /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/skills" element={<ProtectedRoute><ErrorBoundary><LazyPage><SkillMarket /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/tasks" element={<ProtectedRoute><ErrorBoundary><LazyPage><TaskCenter /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/finance" element={<ProtectedRoute><ErrorBoundary><LazyPage><FinanceCenter /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/social" element={<ProtectedRoute><ErrorBoundary><LazyPage><SocialGraphPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/protocols" element={<ProtectedRoute><ErrorBoundary><LazyPage><ProtocolsPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/gateway" element={<ProtectedRoute><ErrorBoundary><LazyPage><GatewayPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/security" element={<ProtectedRoute><ErrorBoundary><LazyPage><SecurityPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/admin" element={<ProtectedRoute><ErrorBoundary><LazyPage><AdminPage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                  <Route path="/more" element={<ProtectedRoute><ErrorBoundary><LazyPage><MorePage /></LazyPage></ErrorBoundary></ProtectedRoute>} />
                </>
              )}
            </Route>
          </Routes>
        </BrowserRouter>
      </ThemeInitializer>
    </RealtimeProvider>
  );
}

export default App;
