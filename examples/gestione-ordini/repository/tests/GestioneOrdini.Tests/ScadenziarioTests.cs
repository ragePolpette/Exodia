namespace GestioneOrdini.Tests;

public class ScadenziarioTests
{
    [Fact]
    public void DataFattura_AggiungeIGiorni()
    {
        Assert.Equal(new DateOnly(2026, 4, 9), Scadenziario.DataFattura(new DateOnly(2026, 3, 10), 30));
    }

    [Theory]
    [InlineData("2026-03-10", 0, "2026-03-31")]
    [InlineData("2026-03-10", 30, "2026-04-30")]
    [InlineData("2026-03-15", 60, "2026-05-31")]
    [InlineData("2026-12-05", 30, "2027-01-31")]
    public void FineMese_DaLUltimoGiornoDelMese(string dataFattura, int giorni, string attesa)
    {
        Assert.Equal(DateOnly.Parse(attesa), Scadenziario.FineMese(DateOnly.Parse(dataFattura), giorni));
    }

    [Fact]
    public void FineMese_RifiutaGiorniCheNonSonoMesi()
    {
        Assert.Throws<ArgumentException>(() => Scadenziario.FineMese(new DateOnly(2026, 3, 10), 45));
    }
}
