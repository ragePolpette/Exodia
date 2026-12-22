# Instructions for agents working on invoice-kit

- Code lives in `src/`, tests in `test/`. Change nothing else.
- Plain JavaScript modules, no dependencies. Keep functions small and changes minimal.
- Amounts are numbers of euros. A public function returns an amount exact to the cent.
- Every bug fix comes with a test in `test/` that fails without it.
- Check the work with `npm test`.
