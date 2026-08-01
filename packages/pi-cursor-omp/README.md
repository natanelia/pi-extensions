# @nat/pi-cursor-omp

Pi provider adapter for Cursor models through OMP's Cursor harness. Each request runs `omp` in JSON mode with the current Pi workspace and context.

The provider id is `cursor`. It requires the `omp` command on `PATH` and reuses `CURSOR_ACCESS_TOKEN` or Pi's stored Cursor OAuth access token.
