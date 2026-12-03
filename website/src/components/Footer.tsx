import { Link } from 'react-router-dom';

export default function Footer() {
  return <footer className="qz-footer site-footer" lang="en"><div className="site-chrome-inner site-footer-links">
    <Link to="/about" className="min-h-11">About Us</Link>
    <Link to="/terms" className="min-h-11">Terms &amp; Conditions</Link>
    <Link to="/privacy" className="min-h-11">Privacy Policy</Link>
  </div></footer>;
}
