import { createRoot } from 'react-dom/client';
import * as pdfjsLib from 'pdfjs-dist';
import { App } from './App';
import './styles.css';

// pdf.js worker is published next to the page as its own file
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', document.baseURI).href;

createRoot(document.getElementById('root')!).render(<App />);
