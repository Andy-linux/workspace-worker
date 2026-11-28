param(
  [Parameter(Mandatory=$true)][ValidateSet('bundle','context_sheet')][string]$Mode,
  [Parameter(Mandatory=$true)][string]$InputPath,
  [Parameter(Mandatory=$true)][string]$OutputDir
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$inputData=[IO.File]::ReadAllText($InputPath,[Text.Encoding]::UTF8) | ConvertFrom-Json
$latin=[Drawing.Font]::new('Consolas',20,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
$cjk=[Drawing.Font]::new('Microsoft YaHei UI',20,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
$heading=[Drawing.Font]::new('Consolas',24,[Drawing.FontStyle]::Bold,[Drawing.GraphicsUnit]::Pixel)
$small=[Drawing.Font]::new('Consolas',13,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
$coverFont=[Drawing.Font]::new('Consolas',11,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
$fmt=[Drawing.StringFormat]::GenericTypographic.Clone()
$ink=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(24,34,45))
$muted=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(66,82,98))
$white=[Drawing.SolidBrush]::new([Drawing.Color]::White)
$accent=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(20,46,68))
$paper=[Drawing.Color]::FromArgb(251,252,253)
function Get-CellWidth([string]$g) {
  if ([int][char]$g[0] -ge 0x2ff) { return 2 }; return 1
}
function Get-WrappedLines([string]$text) {
  $out=[Collections.Generic.List[string]]::new()
  foreach($line in [regex]::Split($text,"\r\n|\n|\r")) {
    $line=$line.Replace([string][char]0xFEFF,'').Replace([string][char]0,'\0').Replace("	",'    ')
    $line=[regex]::Replace($line,'[\x01-\x08\x0B\x0C\x0E-\x1F]',{param($m) '\x'+([int][char]$m.Value[0]).ToString('X2')})
    $buf=[Text.StringBuilder]::new();$cells=0
    $e=[Globalization.StringInfo]::GetTextElementEnumerator($line)
    while($e.MoveNext()){
      $g=[string]$e.GetTextElement();$w=Get-CellWidth $g
      if($cells+$w -gt 59){$out.Add($buf.ToString());[void]$buf.Clear();$cells=0}
      [void]$buf.Append($g);$cells+=$w
    }
    $out.Add($buf.ToString())
  }
  return ,$out.ToArray()
}
function Draw-Cells($g,[string]$line,[float]$y){
  $x=28
  $en=[Globalization.StringInfo]::GetTextElementEnumerator($line)
  while($en.MoveNext()){
    $part=[string]$en.GetTextElement();$w=Get-CellWidth $part
    $font=if($w -eq 2){$cjk}else{$latin}
    if($part -ne ' '){$g.DrawString($part,$font,$ink,[float]$x,$y,$fmt)}
    $x+=12*$w
  }
}
function New-Surface([int]$width,[int]$height){
  $bmp=[Drawing.Bitmap]::new($width,$height,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g=[Drawing.Graphics]::FromImage($bmp);$g.Clear($paper)
  $g.TextRenderingHint=[Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  return @($bmp,$g)
}
try {
  if($Mode -eq 'bundle'){
    $surface=New-Surface 256 96;$bmp=$surface[0];$g=$surface[1]
    try{
      $g.FillRectangle($accent,0,0,256,22)
      $g.DrawString('GWW BUNDLE',$small,$white,[float]9,[float]4,$fmt)
      $y=27
      foreach($line in @($inputData.cover_lines) | Select-Object -First 5){
        $s=[string]$line
        if($s.Length -gt 36){$s=$s.Substring(0,33)+'...'}
        $g.DrawString($s,$coverFont,$ink,[float]8,[float]$y,$fmt);$y+=13
      }
      $bmp.Save((Join-Path $OutputDir 'page-01.png'),[Drawing.Imaging.ImageFormat]::Png)
    }finally{$g.Dispose();$bmp.Dispose()}
    return
  }
  $lines=Get-WrappedLines ([string]$inputData.text)
  $height=if($lines.Count -le 27){1024}else{1536}
  $perPage=if($height -eq 1024){27}else{46}
  $count=[int][Math]::Ceiling($lines.Count/$perPage)
  if($count -lt 1){$count=1}
  if($count -gt 8){throw 'Context exceeds 8 readable pages; split it explicitly.'}
  for($page=1;$page -le $count;$page++){
    $surface=New-Surface 768 $height;$bmp=$surface[0];$g=$surface[1]
    try{
      $g.FillRectangle($accent,0,0,768,78)
      $g.DrawString('GWW CONTEXT',$heading,$white,[float]28,[float]13,$fmt)
      $g.DrawString(('PAGE {0}/{1}   SHA256 {2}' -f $page,$count,$inputData.digest),$small,$white,[float]28,[float]48,$fmt)
      $start=($page-1)*$perPage;$stop=[Math]::Min($lines.Count,$start+$perPage)
      for($i=$start;$i -lt $stop;$i++){Draw-Cells $g $lines[$i] ([float](96+30*($i-$start)))}
      $g.DrawString('UTF-8 original and manifest embedded in gWWd',$small,$muted,[float]28,[float]($height-28),$fmt)
      $bmp.Save((Join-Path $OutputDir ('page-{0:00}.png' -f $page)),[Drawing.Imaging.ImageFormat]::Png)
    }finally{$g.Dispose();$bmp.Dispose()}
  }
}finally{
  foreach($x in @($latin,$cjk,$heading,$small,$coverFont,$fmt,$ink,$muted,$white,$accent)){$x.Dispose()}
}
