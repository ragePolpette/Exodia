namespace GestioneOrdini.Tests;

public class EsportatoreCsvTests
{
    [Fact]
    public void Esporta_ScriveIntestazioneERighe()
    {
        var ordine = new Ordine("2026-0001", new DateOnly(2026, 3, 10),
        [
            new RigaOrdine("VIT-01", "Viti 4x40", 10, 2.50m),
            new RigaOrdine("TRA-01", "Trapano", 1, 1234.50m)
        ]);

        Assert.Equal(
            "Ordine;Codice;Descrizione;Quantita;Imponibile\r\n" +
            "2026-0001;VIT-01;Viti 4x40;10;25,00\r\n" +
            "2026-0001;TRA-01;Trapano;1;1234,50\r\n",
            EsportatoreCsv.Esporta(ordine));
    }
}
