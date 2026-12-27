import { render } from '@solidjs/web';
import App from './App';
import './styles.css';
import './components/workspace-header.css';
import './components/phone-review.css';

const root = document.getElementById('root');
if (!root) throw new Error('Bluewing mount element is missing.');

if (import.meta.env.VITE_BLUEWING_CLOUD === '1') {
  void import('./cloud/Hosted').then(({ mount }) => mount(root));
} else render(() => <App />, root);
