using System.Text.Json;

namespace GestioneOrdini;

/// <summary>Costo di spedizione e imponibile da cui la spedizione è gratuita.</summary>
public sealed record CondizioniSpedizione(decimal CostoFisso, decimal SogliaGratuita)
{
    /// <summary>Legge il contenuto di <c>config/spedizioni.json</c>.</summary>
    public static CondizioniSpedizione DaJson(string json) =>
        JsonSerializer.Deserialize<CondizioniSpedizione>(json, JsonSerializerOptions.Web)
        ?? throw new ArgumentException("Le condizioni di spedizione sono vuote.", nameof(json));
}

/// <summary>Totali di un ordine, in euro.</summary>
public sealed record TotaliOrdine(decimal Imponibile, decimal Iva, decimal Spedizione)
{
    public decimal Totale => Imponibile + Iva + Spedizione;
}

public static class CalcolatoreTotali
{
    /// <summary>Imponibile di una riga: prezzo per quantità, meno lo sconto.</summary>
    public static decimal ImponibileRiga(RigaOrdine riga)
    {
        if (riga.ScontoPercentuale is < 0m or > 100m)
        {
            throw new ArgumentOutOfRangeException(nameof(riga), "Lo sconto deve essere tra 0 e 100.");
        }

        var lordo = riga.PrezzoUnitario * riga.Quantita;
        return Arrotonda(lordo * (100m - riga.ScontoPercentuale) / 100m);
    }

    public static decimal IvaRiga(RigaOrdine riga) => Arrotonda(ImponibileRiga(riga) * riga.AliquotaIva / 100m);

    public static TotaliOrdine Calcola(Ordine ordine, CondizioniSpedizione condizioni)
    {
        var imponibile = ordine.Righe.Sum(ImponibileRiga);
        var iva = ordine.Righe.Sum(IvaRiga);
        var spedizione = imponibile >= condizioni.SogliaGratuita ? 0m : condizioni.CostoFisso;
        return new TotaliOrdine(imponibile, iva, spedizione);
    }

    private static decimal Arrotonda(decimal importo) => Math.Round(importo, 2);
}
