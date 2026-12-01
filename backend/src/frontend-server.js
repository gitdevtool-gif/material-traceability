const express = require('express');
const path = require('path');
const compression = require('compression');

const app = express();
app.use(compression());

const publicDir = path.join(__dirname, '..', 'public');
require('./spa-static').mountSpa(app, publicDir); // no-cache index.html; old-build JS reloads the page

const PORT = process.env.FRONTEND_PORT || 3008;
app.listen(PORT, () => {
  console.log(`Frontend server running on port ${PORT}`);
});
