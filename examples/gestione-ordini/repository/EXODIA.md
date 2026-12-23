# Istruzioni per gli agenti su GestioneOrdini

- Il codice sta in `src/`, i test in `tests/`. Non modificare altro: `config/` è gestita dall'ufficio spedizioni, la pipeline da chi pubblica.
- C# su .NET, nessuna dipendenza nuova. Nomi e messaggi in italiano, come nel codice esistente. Modifiche piccole.
- Gli importi sono `decimal` in euro. Si arrotonda al centesimo per riga, come fa la contabilità: mezzo centesimo va sempre per eccesso (9,225 diventa 9,23).
- Termini di pagamento "N giorni fine mese": ogni 30 giorni valgono un mese di calendario. La scadenza è l'ultimo giorno del mese a cui si arriva. Esempio: fattura del 15 marzo, 60 giorni fine mese, scadenza 31 maggio.
- I file CSV vanno a un foglio di calcolo: separatore `;`, virgola nei decimali.
- Ogni correzione porta con sé un test in `tests/` che senza la correzione fallisce.
- Controlla il lavoro con `dotnet test`.
