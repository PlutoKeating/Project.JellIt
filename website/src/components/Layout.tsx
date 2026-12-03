import { useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Header from './Header';
import Footer from './Footer';
import { useLang } from '../i18n';

export default function Layout() {
  const { pathname } = useLocation();
  const { lang } = useLang();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return <div className="qz-page site-shell">
    <a className="site-skip" href="#content">{lang === 'zh' ? '跳到正文' : 'Skip to content'}</a>
    <Header />
    <main id="content" tabIndex={-1} className="flex-1"><Outlet /></main>
    <Footer />
  </div>;
}
