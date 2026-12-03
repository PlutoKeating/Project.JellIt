import { Routes, Route, Navigate } from 'react-router-dom';
import Layout from './components/Layout';
import Home from './pages/Home';
import Features from './pages/Features';
import Download from './pages/Download';
import Privacy from './pages/Privacy';
import About from './pages/About';
import Terms from './pages/Terms';
import VerifyAuth from './pages/VerifyAuth';
import AppClient from './app-client/AppClient';

export default function App() {
  return (
    <Routes>
      <Route path="app" element={<AppClient />} />
      <Route path="app/auth" element={<AppClient returning />} />
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="features" element={<Features />} />
        <Route path="download" element={<Download />} />
        <Route path="privacy" element={<Privacy />} />
        <Route path="about" element={<About />} />
        <Route path="terms" element={<Terms />} />
        <Route path="auth/verify" element={<VerifyAuth />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
