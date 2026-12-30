// Loaded before every unit test: no test may use a real J-Link.
process.env.JLINK_MCP_NO_HARDWARE = "1";
delete process.env.JLINK_INSTALL_DIR;
