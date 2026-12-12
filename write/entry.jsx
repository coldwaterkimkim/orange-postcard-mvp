import { maintainDrafts } from '../mock/draft.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import Wizard from './app.jsx';

maintainDrafts();

createRoot(document.getElementById('root')).render(<Wizard />);
