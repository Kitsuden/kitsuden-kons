- **The kon registry workflow can write its branch.** The first run signed every kon and then
  failed to push the `registry` branch: git over HTTPS refuses a bearer header and then asks for a
  user name. The token now goes as basic auth for `x-access-token`, set once for the run's folder.
  A failure to read an existing `registry` branch now stops the run, instead of starting an empty
  branch that would publish everything again.
