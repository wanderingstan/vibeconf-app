// The name people see: menus, About, window titles.
//
// app.name (productName) says the same since the bundle rename; this stays
// the one place the visible name is spelled, so menus and titles don't
// depend on build metadata (a source run's app.name, say).
module.exports = { DISPLAY_NAME: 'Open Meetings' };
