namespace GestioneOrdini;

/// <summary>Una riga d'ordine. Il prezzo è unitario, senza IVA; lo sconto e l'aliquota sono percentuali.</summary>
public sealed record RigaOrdine(
    string Codice,
    string Descrizione,
    int Quantita,
    decimal PrezzoUnitario,
    decimal ScontoPercentuale = 0m,
    decimal AliquotaIva = 22m);

/// <summary>Un ordine confermato dal cliente.</summary>
public sealed record Ordine(string Numero, DateOnly Data, IReadOnlyList<RigaOrdine> Righe);
