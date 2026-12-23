namespace GestioneOrdini.Tests;

public class CalcolatoreTotaliTests
{
    private static readonly CondizioniSpedizione Condizioni = new(CostoFisso: 7.50m, SogliaGratuita: 100m);

    private static Ordine OrdineCon(params RigaOrdine[] righe) => new("2026-0001", new DateOnly(2026, 3, 10), righe);

    [Fact]
    public void ImponibileRiga_ToglieLoSconto()
    {
        var riga = new RigaOrdine("VIT-01", "Viti 4x40", Quantita: 10, PrezzoUnitario: 2.50m, ScontoPercentuale: 20m);

        Assert.Equal(20.00m, CalcolatoreTotali.ImponibileRiga(riga));
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(101)]
    public void ImponibileRiga_RifiutaUnoScontoImpossibile(int sconto)
    {
        var riga = new RigaOrdine("VIT-01", "Viti 4x40", 1, 2.50m, sconto);

        Assert.Throws<ArgumentOutOfRangeException>(() => CalcolatoreTotali.ImponibileRiga(riga));
    }

    [Fact]
    public void Calcola_UsaLAliquotaDiOgniRiga()
    {
        var ordine = OrdineCon(
            new RigaOrdine("TRA-01", "Trapano", 1, 80.00m),
            new RigaOrdine("MAN-01", "Manuale", 2, 5.00m, AliquotaIva: 4m));

        var totali = CalcolatoreTotali.Calcola(ordine, Condizioni);

        Assert.Equal(new TotaliOrdine(Imponibile: 90.00m, Iva: 18.00m, Spedizione: 7.50m), totali);
        Assert.Equal(115.50m, totali.Totale);
    }

    [Fact]
    public void Calcola_DallaSogliaLaSpedizioneEGratuita()
    {
        var ordine = OrdineCon(new RigaOrdine("TRA-02", "Trapano a colonna", 1, 100.00m));

        Assert.Equal(0m, CalcolatoreTotali.Calcola(ordine, Condizioni).Spedizione);
    }

    [Fact]
    public void DaJson_LeggeLeCondizioni()
    {
        var condizioni = CondizioniSpedizione.DaJson("""{ "costoFisso": 7.50, "sogliaGratuita": 100.00 }""");

        Assert.Equal(Condizioni, condizioni);
    }
}
