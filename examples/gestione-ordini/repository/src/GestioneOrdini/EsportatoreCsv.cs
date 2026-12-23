using System.Globalization;
using System.Text;

namespace GestioneOrdini;

/// <summary>Esporta le righe di un ordine per il foglio di calcolo del magazzino.</summary>
public static class EsportatoreCsv
{
    private const char Separatore = ';';

    private static readonly CultureInfo Formato = CreaFormato();

    public static string Esporta(Ordine ordine)
    {
        var csv = new StringBuilder();
        AggiungiRiga(csv, "Ordine", "Codice", "Descrizione", "Quantita", "Imponibile");
        foreach (var riga in ordine.Righe)
        {
            AggiungiRiga(
                csv,
                ordine.Numero,
                riga.Codice,
                riga.Descrizione,
                riga.Quantita.ToString(Formato),
                CalcolatoreTotali.ImponibileRiga(riga).ToString("0.00", Formato));
        }

        return csv.ToString();
    }

    private static void AggiungiRiga(StringBuilder csv, params string[] campi) =>
        csv.Append(string.Join(Separatore, campi)).Append("\r\n");

    // Scritto a mano: il risultato non deve dipendere dalla lingua del server.
    private static CultureInfo CreaFormato()
    {
        var formato = (CultureInfo)CultureInfo.InvariantCulture.Clone();
        formato.NumberFormat.NumberDecimalSeparator = ",";
        return formato;
    }
}
