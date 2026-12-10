from pathlib import Path
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.colors import HexColor, Color
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from pypdf import PdfReader

root = Path('/Users/qichengwen/My_App_UI/Argus')
out = root / 'output/pdf/A4-分类标签-纪念品书籍杂项.pdf'
pdfmetrics.registerFont(TTFont('LabelChinese', '/System/Library/Fonts/STHeiti Medium.ttc', subfontIndex=1))
W, H = A4
c = canvas.Canvas(str(out), pagesize=A4, pageCompression=1)
c.setTitle('A4 分类标签：纪念品、书籍、杂项')
c.setAuthor('')
c.setSubject('A4 纵向，三等分分类标签')

def souvenir():
    c.roundRect(-28, -27, 56, 38, 2, stroke=1, fill=0)
    c.roundRect(-32, 10, 64, 11, 2, stroke=1, fill=0)
    c.line(-4, -27, -4, 21)
    c.line(4, -27, 4, 21)
    p = c.beginPath()
    p.moveTo(0, 21)
    p.curveTo(-7, 39, -25, 39, -22, 28)
    p.curveTo(-20, 20, -8, 21, 0, 21)
    p.curveTo(7, 39, 25, 39, 22, 28)
    p.curveTo(20, 20, 8, 21, 0, 21)
    c.drawPath(p, stroke=1, fill=0)

def books():
    p = c.beginPath()
    p.moveTo(0, 19)
    p.curveTo(-9, 27, -21, 28, -31, 25)
    p.lineTo(-31, -20)
    p.curveTo(-20, -17, -8, -18, 0, -26)
    p.curveTo(8, -18, 20, -17, 31, -20)
    p.lineTo(31, 25)
    p.curveTo(21, 28, 9, 27, 0, 19)
    p.lineTo(0, -26)
    c.drawPath(p, stroke=1, fill=0)
    for y in (13, 3, -7):
        p = c.beginPath()
        p.moveTo(-23, y)
        p.curveTo(-17, y+1, -11, y, -7, y-3)
        c.drawPath(p)
        p = c.beginPath()
        p.moveTo(7, y-3)
        p.curveTo(11, y, 17, y+1, 23, y)
        c.drawPath(p)

def miscellaneous():
    c.circle(-17, 20, 8, stroke=1, fill=0)
    c.saveState()
    c.translate(13, 18)
    c.rotate(-12)
    c.roundRect(-9, -9, 18, 18, 1.5, stroke=1, fill=0)
    c.restoreState()
    p = c.beginPath()
    p.moveTo(-7, 7)
    p.lineTo(0, 17)
    p.lineTo(7, 7)
    p.close()
    c.drawPath(p, stroke=1, fill=0)
    c.roundRect(-28, -27, 56, 29, 3, stroke=1, fill=0)
    c.roundRect(-32, 2, 64, 7, 2, stroke=1, fill=0)
    c.roundRect(-9, -12, 18, 5, 2, stroke=1, fill=0)

rows = [
    ('纪念品', '#925768', '#FCF5F7', '#E5CCD4', souvenir),
    ('书籍', '#655184', '#F8F6FC', '#D7CEE7', books),
    ('杂项', '#376E70', '#F3F9F8', '#C5DEDA', miscellaneous),
]
third = H / 3
for i, (title, ink, bg, border, icon) in enumerate(rows):
    y0 = H - (i + 1) * third
    cy = y0 + third / 2
    c.setFillColor(HexColor(bg))
    c.setStrokeColor(HexColor(border))
    c.setLineWidth(0.8)
    c.roundRect(19, y0 + 16, W - 38, third - 32, 12, fill=1, stroke=1)
    c.setFillColor(Color(1, 1, 1))
    c.circle(W / 2, cy + 40, 43, stroke=0, fill=1)
    c.saveState()
    c.translate(W / 2, cy + 40)
    c.setStrokeColor(HexColor(ink))
    c.setFillColor(HexColor(ink))
    c.setLineWidth(2.25)
    c.setLineCap(1)
    c.setLineJoin(1)
    c.scale(0.88, 0.88)
    icon()
    c.restoreState()
    c.setFillColor(HexColor(ink))
    size = 58
    tracking = 10 if len(title) == 2 else 5
    width = pdfmetrics.stringWidth(title, 'LabelChinese', size) + tracking * (len(title) - 1)
    t = c.beginText((W - width) / 2, cy - 61)
    t.setFont('LabelChinese', size)
    t.setCharSpace(tracking)
    t.textOut(title)
    c.drawText(t)

# Two precise cut lines divide the sheet into three 210 x 99 mm labels.
c.setLineWidth(0.45)
c.setStrokeColor(HexColor('#ADB2B6'))
c.setDash(3, 4)
for y in (third, 2 * third):
    c.line(12, y, W - 12, y)
c.setDash()
c.showPage()
c.save()
reader = PdfReader(str(out))
assert len(reader.pages) == 1
page = reader.pages[0]
assert abs(float(page.mediabox.width) - W) < .01
assert abs(float(page.mediabox.height) - H) < .01
text = page.extract_text()
for title, *_ in rows:
    assert title in text, repr(text)
print(out)
print('Validated: 1 A4 page; three 210 x 99 mm sections; all category text present.')
