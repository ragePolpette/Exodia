namespace GestioneOrdini;

/// <summary>Calcola le scadenze di pagamento delle fatture.</summary>
public static class Scadenziario
{
    /// <summary>Scadenza a un numero di giorni dalla data della fattura.</summary>
    public static DateOnly DataFattura(DateOnly dataFattura, int giorni)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(giorni);
        return dataFattura.AddDays(giorni);
    }

    /// <summary>Scadenza "N giorni fine mese", con N multiplo di 30.</summary>
    public static DateOnly FineMese(DateOnly dataFattura, int giorni)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(giorni);
        if (giorni % 30 != 0)
        {
            throw new ArgumentException("I giorni devono essere un multiplo di 30.", nameof(giorni));
        }

        return UltimoGiornoDelMese(dataFattura.AddDays(giorni));
    }

    private static DateOnly UltimoGiornoDelMese(DateOnly data) =>
        new(data.Year, data.Month, DateTime.DaysInMonth(data.Year, data.Month));
}
