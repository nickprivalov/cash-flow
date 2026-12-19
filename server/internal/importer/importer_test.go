package importer

import "testing"

func TestParseCSVGuessSingleAmount(t *testing.T) {
	csv := "Date,Description,Amount\n01/15/2026,KROGER #12,-45.10\n01/16/2026,\"PAYROLL, ACME\",2500.00\n"
	res, err := Parse(csv, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Format != "csv" || !res.Mapping.HasHeader || res.Mapping.DateColumn != 0 || res.Mapping.AmountColumn != 2 {
		t.Fatalf("mapping = %+v", res.Mapping)
	}
	if len(res.Txns) != 2 || res.Txns[0].AmountCents != -4510 || res.Txns[0].Date != "2026-01-15" || res.Txns[1].Payee != "PAYROLL, ACME" {
		t.Fatalf("txns = %+v", res.Txns)
	}
}

func TestParseCSVSplitColumns(t *testing.T) {
	csv := "Posted Date;Payee;Debit;Credit\n2026-02-01;Coffee;4.50;\n2026-02-02;Refund;;12.00\n"
	res, err := Parse(csv, nil)
	if err != nil {
		t.Fatal(err)
	}
	m := res.Mapping
	if m.Delimiter != ";" || m.AmountMode != "split" || m.DebitColumn != 2 || m.CreditColumn != 3 {
		t.Fatalf("mapping = %+v", m)
	}
	if res.Txns[0].AmountCents != -450 || res.Txns[1].AmountCents != 1200 {
		t.Fatalf("txns = %+v", res.Txns)
	}
}

func TestParseCSVExplicitMappingAndInvert(t *testing.T) {
	csv := "15/03/2026,Groceries,30.00\n16/03/2026,Payment,-100.00\n"
	m := &Mapping{Delimiter: ",", DateColumn: 0, DateFormat: "DMY", AmountMode: "single", AmountColumn: 2,
		PayeeColumn: 1, DescriptionColumn: -1, ExternalIDColumn: -1, DebitColumn: -1, CreditColumn: -1, Invert: true}
	res, err := Parse(csv, m)
	if err != nil {
		t.Fatal(err)
	}
	if res.Txns[0].Date != "2026-03-15" || res.Txns[0].AmountCents != -3000 || res.Txns[1].AmountCents != 10000 {
		t.Fatalf("txns = %+v", res.Txns)
	}
}

func TestParseCSVBadRow(t *testing.T) {
	res, err := Parse("Date,Payee,Amount\nnot a date,X,1.00\n2026-01-01,Y,abc\n", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Txns[0].Error == "" || res.Txns[1].Error == "" {
		t.Fatalf("expected row errors: %+v", res.Txns)
	}
}

const sgmlOFX = `OFXHEADER:100
DATA:OFXSGML
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260105120000[-5:EST]<TRNAMT>-12.34<FITID>A1<NAME>COFFEE SHOP<MEMO>latte
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260106<TRNAMT>100.00<FITID>A2<NAME>DEPOSIT
</BANKTRANLIST><LEDGERBAL><BALAMT>1234.56<DTASOF>20260107</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`

const xmlOFX = `<?xml version="1.0"?><?OFX OFXHEADER="200"?>
<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20260210</DTPOSTED><TRNAMT>-50.00</TRNAMT><FITID>X9</FITID><NAME>GAS</NAME></STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>-50.00</BALAMT><DTASOF>20260211</DTASOF></LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`

func TestParseOFX(t *testing.T) {
	res, err := Parse(sgmlOFX, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Format != "ofx" || len(res.Txns) != 2 {
		t.Fatalf("res = %+v", res)
	}
	a := res.Txns[0]
	if a.Date != "2026-01-05" || a.AmountCents != -1234 || a.ExternalID != "A1" || a.Payee != "COFFEE SHOP" || a.Description != "latte" {
		t.Fatalf("txn = %+v", a)
	}
	if res.Balance == nil || *res.Balance != 123456 || res.BalanceDate != "2026-01-07" {
		t.Fatalf("balance = %v %s", res.Balance, res.BalanceDate)
	}
	res, err = Parse(xmlOFX, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Txns) != 1 || res.Txns[0].AmountCents != -5000 || res.Txns[0].ExternalID != "X9" || *res.Balance != -5000 {
		t.Fatalf("xml res = %+v", res)
	}
}

func TestParseDate(t *testing.T) {
	cases := map[[2]string]string{
		{"2026-03-04", "auto"}:   "2026-03-04",
		{"03/04/2026", "auto"}:   "2026-03-04",
		{"03/04/2026", "DMY"}:    "2026-04-03",
		{"Mar 4, 2026", "auto"}:  "2026-03-04",
		{"4 Mar 2026", "auto"}:   "2026-03-04",
		{"3/4/26", "MDY"}:        "2026-03-04",
	}
	for in, want := range cases {
		got, err := ParseDate(in[0], in[1])
		if err != nil || got != want {
			t.Errorf("ParseDate(%q, %s) = %s, %v; want %s", in[0], in[1], got, err, want)
		}
	}
}
